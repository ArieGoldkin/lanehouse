import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { is } from "valibot";
import {
  CHAT_COMMAND_DESCRIPTION_BYTES, CHAT_COMMAND_HINT_BYTES, CHAT_COMMAND_NAME_BYTES, CHAT_MODEL_LIMIT, ChatModelSchema, ClaudeEffortLevelSchema, LabelSchema,
  CHAT_COMMAND_PAGE_BYTES, CHAT_COMMAND_ROWS, COMMAND_NAME, slashCommandTreatment,
  type ChatCommandCatalog, type ChatCommandPage, type ChatCommandRow, type ChatModel, type EffortLevel,
} from "../../../../../packages/contracts/src/index.ts";
import { reportedEfforts } from "../effort.ts";
import type { ChatClock, ClaudePort, QueryHandle } from "./port.ts";
import { readUltracode } from "./settings.ts";
import { record } from "./timeline.ts";

export const CLAUDE_SETTING_SOURCES = ["user", "project", "local"] as const;
export const CATALOG_DISCOVERY_MS = 25_000;
const RETRY_MS = 2_000;
const MAX_RETRY_MS = 16_000;
const REFRESH_MS = 300_000;
const RETENTION_MS = 600_000;
const WORKSPACE_LIMIT = 16;
const USER_CATALOG = ""; // An absolute workspace path never uses this key.
const MODEL_CATALOG_BYTES = 8 * 1024;
export const LOADING_COMMANDS: ChatCommandCatalog = { state: "loading", rows: [], overflow: false };
export const FAILED_COMMANDS: ChatCommandCatalog = { state: "failed", rows: [], overflow: false };
const RESTART_COMMANDS: ChatCommandCatalog = { ...FAILED_COMMANDS, restartRequired: true };

function boundedLine(value: unknown, max: number) {
  if (typeof value !== "string") return;
  const newline = value.search(/[\r\n\u2028\u2029]/u);
  const head = newline === -1 ? value : value.slice(0, newline);
  let bytes = 0;
  let line = "";
  for (const character of head) {
    if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(character)) continue;
    bytes += Buffer.byteLength(character);
    if (bytes > max) break;
    line += character;
  }
  return line.trim() || undefined;
}

export function providerCatalog(value: unknown, source?: "live"): ChatCommandCatalog | undefined {
  if (!Array.isArray(value)) return;
  const rows = new Map<string, { row: ChatCommandRow; builtin: boolean }>();
  let overflow = false;
  for (const entry of value) {
    const metadata = record(entry);
    const name = typeof entry === "string" ? entry : metadata.name;
    if (typeof name !== "string" || name.length > CHAT_COMMAND_NAME_BYTES || !COMMAND_NAME.test(name)) continue;
    if (slashCommandTreatment("/" + name)) continue;
    const prior = rows.get(name);
    const builtin = metadata.builtin === true;
    if (prior && (prior.builtin || !builtin)) continue;
    if (!prior && rows.size >= CHAT_COMMAND_ROWS) {
      overflow = true;
      continue;
    }
    rows.set(name, { builtin, row: {
      name,
      description: boundedLine(metadata.description, CHAT_COMMAND_DESCRIPTION_BYTES),
      argumentHint: boundedLine(metadata.argumentHint, CHAT_COMMAND_HINT_BYTES),
    } });
  }
  return { state: "ready", source, rows: [...rows.values()].map(({ row }) => row), overflow };
}

type ModelVersion = { family: string; major: number; minor?: number };
// effortReported: the row said whether it takes effort (supportsEffort false, or a list, even empty). Only a row
// that said nothing inherits levels from its canonical model.
type ReportedModel = { model: ChatModel; resolvedModel?: string; version?: ModelVersion; effortReported?: true };
export type ClaudeModelCatalog = { full: ReportedModel[]; latest: ChatModel[] };

const modelIdVersion = /(?:^|[.:/])claude-(?<family>[a-z][a-z0-9]*)-(?<major>\d+)(?:[-.](?<minor>\d{1,3})(?!\d))?(?=$|[-.:@\[])/iu;
const legacyIdVersion = /(?:^|[.:/])claude-(?<major>\d+)(?:[-.](?<minor>\d{1,3})(?!\d))?-(?<family>[a-z][a-z0-9]*)(?=$|[-.:@\[])/iu;
const modelLabelVersion = /^(?:claude\s+)?(?<family>[a-z][a-z0-9]*)\s+(?<major>\d+)(?:\.(?<minor>\d+))?(?=$|[\s(])/iu;

function parseModelVersion(match: RegExpMatchArray | null | undefined): ModelVersion | undefined {
  if (!match?.groups) return;
  const { family, major: majorText, minor: minorText } = match.groups;
  const major = Number(majorText);
  const minor = minorText === undefined ? undefined : Number(minorText);
  if (!family || !Number.isSafeInteger(major) || (minor !== undefined && !Number.isSafeInteger(minor))) return;
  return { family: family.toLowerCase(), major, minor };
}

function idVersion(id: string | undefined) {
  return parseModelVersion(id?.match(modelIdVersion) ?? id?.match(legacyIdVersion));
}

function modelLabel(id: unknown, displayName: unknown, version: ModelVersion | undefined) {
  const label = boundedLine(displayName, 128) || id;
  if (!version || typeof label !== "string") return label;
  const familyLabel = label.toLowerCase();
  if (familyLabel !== version.family && familyLabel !== "claude " + version.family) return label;
  return `${label} ${version.major}${version.minor === undefined ? "" : "." + version.minor}`;
}

function reportedModel(entry: unknown): ReportedModel | undefined {
  const { value: id, displayName, resolvedModel: resolved, supportsAutoMode, supportsEffort, supportedEffortLevels } = record(entry);
  if (!is(LabelSchema, id)) return;
  const resolvedModel = is(LabelSchema, resolved) ? resolved : undefined;
  const version = idVersion(resolvedModel) ?? idVersion(id) ??
    parseModelVersion(typeof displayName === "string" ? displayName.trim().match(modelLabelVersion) : undefined);
  const label = modelLabel(id, displayName, version);
  const levels = supportsEffort !== false && Array.isArray(supportedEffortLevels)
    ? reportedEfforts(supportedEffortLevels, (level): level is EffortLevel => is(ClaudeEffortLevelSchema, level))
    : undefined;
  const model = { id, label, ...(typeof supportsAutoMode === "boolean" && { supportsAutoMode }), ...levels };
  // The SDK makes both fields optional: an explicit false wins, a list (even empty) is authoritative, and only a
  // row with neither inherits.
  const effortReported = supportsEffort === false || Array.isArray(supportedEffortLevels);
  if (is(ChatModelSchema, model)) return { model, resolvedModel, version, ...(effortReported && { effortReported: true as const }) };
}

function compareVersion(a: ModelVersion, b: ModelVersion) {
  return a.major - b.major || (a.minor ?? 0) - (b.minor ?? 0);
}

function newestModels(full: ReportedModel[]) {
  const choices = new Map<string, ReportedModel>();
  for (const entry of full) {
    const version = entry.model.id === "default" ? undefined : entry.version;
    const key = version ? "family:" + version.family : "id:" + entry.model.id;
    const prior = choices.get(key);
    if (!prior || (version && prior.version && compareVersion(version, prior.version) > 0)) choices.set(key, entry);
  }

  // Fit the shortlisted rows to the wire budget. Older versions still participate in
  // saved-model lookup and cannot crowd a newer version out of the model menu.
  const latest: ChatModel[] = [];
  let bytes = 2;
  for (const { model } of choices.values()) {
    bytes += jsonBytes(model) + Number(latest.length > 0);
    if (bytes > MODEL_CATALOG_BYTES) break;
    latest.push(model);
    if (latest.length === CHAT_MODEL_LIMIT) break;
  }
  return latest;
}

export function providerModels(value: unknown): ClaudeModelCatalog | undefined {
  if (!Array.isArray(value)) return;
  const models = new Map<string, ReportedModel>();
  for (const raw of value) {
    const entry = reportedModel(raw);
    if (!entry || models.has(entry.model.id)) continue;
    models.set(entry.model.id, entry);
  }
  const full = [...models.values()];
  if (full.length) return { full, latest: newestModels(full) };
}

export function selectedProviderModel(catalog: ClaudeModelCatalog | undefined, id = "default"): ChatModel | undefined {
  if (!catalog) return;
  const exact = catalog.full.find(({ model }) => model.id === id);
  const resolved = exact?.resolvedModel ?? id;
  const canonical = catalog.full.find(({ model }) => model.id === resolved);
  const aliases = catalog.full.filter((entry) =>
    entry !== exact && entry.model.id !== "default" && entry.resolvedModel === resolved);
  // A row's own capability wins, an explicit no included; else the canonical row's, else the first alias that
  // reports it. Only a capability the row left out is inherited.
  const autoMode = canonical?.model.supportsAutoMode ??
    aliases.find(({ model }) => model.supportsAutoMode !== undefined)?.model.supportsAutoMode;
  const levelsFrom = canonical?.effortReported ? canonical : aliases.find(({ effortReported }) => effortReported);
  const fill = (entry: ReportedModel, model = entry.model): ChatModel => {
    const supportsAutoMode = model.supportsAutoMode ?? autoMode;
    const { effortLevels, unavailableEffortLevels } = (entry.effortReported ? model : levelsFrom?.model) ?? {};
    return { ...model, ...(supportsAutoMode !== undefined && { supportsAutoMode }), ...(effortLevels && { effortLevels }),
      ...(unavailableEffortLevels && { unavailableEffortLevels }) };
  };
  if (exact) return fill(exact);
  const alias = aliases.find(({ model }) => model.supportsAutoMode !== undefined) ?? aliases[0];
  return alias && fill(alias, { ...alias.model, id });
}

export function queryCatalogMetadata(handle: QueryHandle) {
  const initial = Promise.resolve().then(() => handle.initializationResult?.()).catch(() => undefined);
  const supported = Promise.resolve().then(() => handle.supportedModels?.()).catch(() => undefined);
  return {
    commands: initial.then((result) => result?.commands),
    models: supported.then((models) => models === undefined
      ? initial.then((result) => providerModels(result?.models))
      : providerModels(models)),
  };
}

export function commandPages(
  target: Pick<ChatCommandPage, "watchId" | "agentId" | "sessionId">,
  revision: number, catalog: ChatCommandCatalog,
): ChatCommandPage[] {
  const pages: ChatCommandPage[] = [];
  const makePage = (): ChatCommandPage => ({
    type: "chat.commands", watchId: target.watchId, agentId: target.agentId, sessionId: target.sessionId,
    revision, page: pages.length, last: false, state: catalog.state, overflow: catalog.overflow,
    source: catalog.source, restartRequired: catalog.restartRequired, rows: [],
  });
  let page = makePage();
  let bytes = jsonBytes(page);
  for (const row of catalog.rows) {
    const size = jsonBytes(row);
    if (bytes + size + Number(page.rows.length > 0) > CHAT_COMMAND_PAGE_BYTES) {
      pages.push(page);
      page = makePage();
      bytes = jsonBytes(page);
    }
    bytes += size + Number(page.rows.length > 0);
    page.rows.push(row);
  }
  page.last = true;
  pages.push(page);
  return pages;
}

function jsonBytes(value: unknown) { return Buffer.byteLength(JSON.stringify(value)); }

// settingsModel: the model a fresh CLI in this folder runs with no --model, as it reports it (getContextUsage, no model
// call): the model Claude Code's settings name, learned without Lanehouse reading a settings file.
type WorkspaceCatalog = ChatCommandCatalog & { models?: ClaudeModelCatalog; settingsModel?: string; ultracodeAvailable?: boolean };
type CacheEntry = {
  catalog: WorkspaceCatalog;
  updated: number;
  retryDelay: number;
  expire?: () => void;
};
type ProbeRequest = {
  cwd: string;
  order: number;
  refresh?: boolean;
  eligible: () => boolean;
  verify: () => Promise<boolean>;
};
type Probe = {
  cwd: string;
  models?: ClaudeModelCatalog | null;
  cancel(): void;
  done: Promise<void>;
  cancelled?: true;
  unconfirmed?: true;
};

// The provider executable, environment and setting sources are fixed for this server instance.
export class WorkspaceCommandCatalog {
  private readonly cache = new Map<string, CacheEntry>();
  // Completed workspace refreshes per workspace, only ever counted up: a live report kept past its CLI holds
  // only until the next one completes.
  private readonly refreshed = new Map<string, number>();
  private readonly pending = new Map<object, ProbeRequest>();
  private readonly userPending = new Map<object, ProbeRequest>();
  private user?: CacheEntry;
  private probe?: Probe;
  private paused = 0;

  constructor(private readonly port: ClaudePort, private readonly clock: ChatClock,
    private readonly hasSpace: (reserved?: boolean) => boolean) {}

  get active() { return Number(!!this.probe); }
  get canPreempt() { return !!this.probe && !this.probe.unconfirmed; }

  get(cwd: string) {
    const catalog = this.cache.get(cwd)?.catalog;
    if (this.probe?.unconfirmed && (!catalog || (catalog.state !== "ready" && !catalog.rows.length))) return RESTART_COMMANDS;
    return catalog;
  }

  userCommands() {
    return this.user?.catalog;
  }

  requestUser(watch: object, request: Omit<ProbeRequest, "cwd">) {
    this.requestProbe(this.userPending, watch, { ...request, cwd: USER_CATALOG });
  }

  refreshes(cwd: string) {
    return this.refreshed.get(cwd) ?? 0;
  }

  models(cwd: string) {
    const probe = this.probe;
    const live = probe?.cwd === cwd && !probe.cancelled && !probe.unconfirmed ? probe.models : undefined;
    return live ?? this.cache.get(cwd)?.catalog.models;
  }

  // The model Claude Code's settings name for this folder, as a fresh CLI in it reported it. Only this folder's: project
  // and local settings differ per folder. None reported: undefined.
  settingsModel(cwd: string) {
    return this.cache.get(cwd)?.catalog.settingsModel;
  }

  ultracodeAvailable(cwd: string) {
    return this.cache.get(cwd)?.catalog.ultracodeAvailable;
  }

  // The last workspace's list, for a name: which models a workspace may use is models().
  anyModels() {
    return [...this.cache.values()].findLast(({ catalog }) => catalog.models)?.catalog.models;
  }

  modelDiscovery(cwd: string) {
    if (this.probe?.unconfirmed) return "unavailable";
    if (this.probe?.cwd === cwd && !this.probe.cancelled) {
      return this.probe.models === null ? "unavailable" : "loading";
    }
    for (const request of this.pending.values()) {
      if (request.cwd === cwd && request.eligible()) return "loading";
    }
    const cached = this.cache.get(cwd)?.catalog;
    return cached && cached.state !== "loading" ? "unavailable" : "idle";
  }

  request(watch: object, request: ProbeRequest) {
    this.requestProbe(this.pending, watch, request);
  }

  private requestProbe(pending: Map<object, ProbeRequest>, watch: object, request: ProbeRequest) {
    if (this.probe?.unconfirmed || this.probe?.cwd === request.cwd) return;
    const status = this.probeStatus(request);
    if (status === "ready" || (status === "backoff" && request.refresh !== undefined)) {
      const prior = pending.get(watch);
      pending.set(watch, { ...request, refresh: prior?.refresh === true ? true : request.refresh ?? prior?.refresh });
    }
    this.pump();
  }

  unwatch(watch: object) {
    this.pending.delete(watch);
    this.userPending.delete(watch);
  }

  private probeStatus({ cwd, refresh }: ProbeRequest) {
    const previous = this.entry(cwd);
    if (!previous || previous.catalog.state === "loading") return "ready";
    const age = this.clock.now() - previous.updated;
    if (previous.catalog.state === "failed" && !previous.catalog.rows.length) {
      return age >= previous.retryDelay ? "ready" : "backoff";
    }
    return refresh === true || (cwd !== USER_CATALOG && age >= REFRESH_MS) ? "ready" : "fresh";
  }

  pump() {
    if (this.paused || this.probe || (!this.pending.size && !this.userPending.size) || !this.hasSpace()) return;
    if (!this.pumpPending(this.userPending)) this.pumpPending(this.pending);
  }

  private pumpPending(pending: Map<object, ProbeRequest>) {
    const newestFirst = [...pending].sort(([, a], [, b]) => b.order - a.order);
    for (const [watch, request] of newestFirst) {
      const status = request.eligible() ? this.probeStatus(request) : "fresh";
      if (status === "backoff") continue;
      pending.delete(watch);
      if (status !== "ready") continue;
      for (const [other, queued] of pending) {
        if (queued.cwd === request.cwd) pending.delete(other);
      }
      this.start(request);
      return true;
    }
    return false;
  }

  private start({ cwd, eligible, verify }: ProbeRequest) {
    const previous = this.entry(cwd);
    // A refresh that cannot learn the settings model keeps the one this folder last reported.
    const previousSettings = previous?.catalog.settingsModel;
    const previousUltracode = previous?.catalog.ultracodeAvailable;
    if (previous?.catalog.state === "failed" && !previous.catalog.rows.length) {
      previous.catalog = { ...LOADING_COMMANDS, settingsModel: previousSettings, ultracodeAvailable: previousUltracode };
    }
    const user = cwd === USER_CATALOG;
    const abort = new AbortController();
    const stopped = Promise.withResolvers<void>();
    const probe: Probe = {
      cwd,
      cancel: () => {
        probe.cancelled = true;
        stopped.resolve();
      },
      done: this.run(cwd, abort, stopped.promise, () => !probe.cancelled && eligible() && this.hasSpace(true), verify, (models) => {
        if (!probe.cancelled) probe.models = models;
      }).then((catalog) => {
        this.probe = undefined;
        if (probe.cancelled || catalog === "deferred") return;
        // Only a refresh that brings models is newer capability data; an empty list or a deadline changes nothing.
        if (catalog?.models?.latest.length) this.refreshed.set(cwd, this.refreshes(cwd) + 1);
        if (user) {
          const failed = previous?.catalog.rows.length ? { ...previous.catalog, state: "failed" as const } : FAILED_COMMANDS;
          const retryDelay = catalog?.state === "ready" ? 0 :
            Math.min(MAX_RETRY_MS, Math.max(RETRY_MS, (previous?.retryDelay ?? 0) * 2));
          this.user = { catalog: catalog?.state === "ready" ? catalog : failed, retryDelay, updated: this.clock.now() };
          this.pump();
          return;
        }
        const settingsModel = catalog?.settingsModel ?? previousSettings;
        const kept = { settingsModel, ultracodeAvailable: catalog?.ultracodeAvailable ?? previousUltracode };
        if (catalog?.state === "ready") this.save(cwd, { ...catalog, models: catalog.models ?? previous?.catalog.models, ...kept }, 0);
        else {
          const cached = this.cache.get(cwd);
          const failed = cached?.catalog.rows.length ? { ...cached.catalog, state: "failed" as const } : FAILED_COMMANDS;
          const delay = Math.min(MAX_RETRY_MS, Math.max(RETRY_MS, (cached?.retryDelay ?? 0) * 2));
          this.save(cwd, { ...failed, models: catalog?.models ?? cached?.catalog.models, ...kept }, delay);
        }
        this.pump();
      }, () => {
        // Unconfirmed close keeps the process slot occupied until server shutdown.
        probe.unconfirmed = true;
        this.pending.clear();
        this.userPending.clear();
        for (const entry of this.cache.values()) {
          if (entry.catalog.state === "failed" && entry.catalog.rows.length) {
            entry.catalog = { ...entry.catalog, restartRequired: true };
          }
        }
      }),
    };
    this.probe = probe;
  }

  preempt() {
    const probe = this.probe;
    if (!probe || probe.unconfirmed) return;
    probe.cancel();
    return probe.done;
  }

  pause() {
    this.paused++;
    return () => {
      this.paused--;
      this.pump();
    };
  }

  forget(cwd: string, cancelProbe = true) {
    if (cancelProbe && this.probe?.cwd === cwd) this.preempt();
    this.evict(cwd);
  }

  async close() {
    this.pending.clear();
    this.userPending.clear();
    await this.preempt();
    for (const cwd of this.cache.keys()) this.evict(cwd);
  }

  private async run(cwd: string, abort: AbortController, stopped: Promise<void>,
    canStart: () => boolean, verify: () => Promise<boolean>, showModels: (models: ClaudeModelCatalog | null) => void):
    Promise<WorkspaceCatalog | "deferred" | undefined> {
    const deadline = Promise.withResolvers<void>();
    const cancelDeadline = this.clock.after(CATALOG_DISCOVERY_MS, deadline.resolve);
    const ended = Promise.race([stopped.then(() => false), deadline.promise.then(() => true)]);
    let handle: QueryHandle | undefined;
    let privateFolder: string | undefined;
    const user = cwd === USER_CATALOG;
    let fallback: WorkspaceCatalog | undefined;
    let deadlineCatalog: WorkspaceCatalog | undefined;
    let models: ClaudeModelCatalog | undefined;
    let invalidWorkspace = false;
    const verifyCurrent = async () => {
      const valid = await verify();
      if (abort.signal.aborted || invalidWorkspace) return false;
      if (!valid) {
        invalidWorkspace = true;
        fallback = undefined;
        models = undefined;
        showModels(null);
        deadline.resolve();
      }
      return valid;
    };
    try {
      if (!await Promise.race([verifyCurrent(), ended])) return;
      if (user) {
        // Use the system temporary root, independent of the workspace and configurable state location.
        privateFolder = await mkdtemp(join(await realpath("/tmp"), "lanehouse-commands-"));
        cwd = privateFolder;
        if (await Promise.race([verifyCurrent(), ended.then(() => false)]) !== true) return;
      }
      if (!canStart()) return "deferred" as const;
      const prompt = { async *[Symbol.asyncIterator]() { await ended; } };
      const query = handle = this.port.query({
        prompt, owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() },
        exited: deadline.resolve,
        userCommandDiscovery: user ? true : undefined,
        options: {
          cwd, persistSession: false, abortController: abort, tools: [], allowedTools: [], mcpServers: {},
          permissionMode: "default",
          settingSources: user ? ["user"] : [...CLAUDE_SETTING_SOURCES],
          settings: { disableAllHooks: true, autoMemoryEnabled: false },
        },
      });
      let ultracodeAvailable: boolean | undefined;
      let ultracodeLookup: Promise<void> | undefined;
      // The settings budget starts after Claude answers, while the probe deadline still includes startup.
      const discoverUltracode = () => {
        if (user) return;
        ultracodeLookup ??= readUltracode(query, this.clock)
          .then(({ available }) => { ultracodeAvailable = available; });
      };
      const init = Promise.withResolvers<WorkspaceCatalog | undefined>();
      void (async () => {
        let sawInit = false;
        try {
          for await (const value of handle!) {
            const frame = record(value);
            if (sawInit || frame.type !== "system" || frame.subtype !== "init" || frame.cwd !== cwd) continue;
            sawInit = true;
            if (!user && !await verifyCurrent()) return;
            fallback = providerCatalog(frame.slash_commands);
            discoverUltracode();
            init.resolve(fallback);
            // Returning the SDK iterator here could close the query before model metadata arrives.
          }
        } finally {
          init.resolve(fallback);
        }
      })().catch(() => {});
      if (user) {
        const metadata = Promise.resolve().then(() => query.initializationResult?.())
          .then((result) => providerCatalog(result?.commands)).catch(() => undefined);
        // The full result may be available before any stream frame. On an older CLI, use its init frame.
        const commands = metadata.then((catalog) => catalog ?? init.promise);
        return await Promise.race([commands, ended.then((keepResults) => keepResults ? fallback : undefined)]);
      }
      const metadata = queryCatalogMetadata(query);
      let reportedCommands: ChatCommandCatalog | undefined;
      const commandLookup = metadata.commands.then(async (commands) => {
        const catalog = providerCatalog(commands);
        if (catalog && await verifyCurrent()) {
          reportedCommands = catalog;
          discoverUltracode();
        }
      });
      const modelLookup = metadata.models.then(async (candidate) => {
        if (candidate && !await verifyCurrent()) return;
        if (abort.signal.aborted || invalidWorkspace) return;
        models = candidate;
        showModels(candidate ?? null);
      });
      // This CLI is fresh and has no --model: the model it reports is the one Claude Code's settings name.
      let settingsModel: string | undefined;
      const settingsLookup = Promise.resolve().then(() => handle!.getContextUsage({ detail: "summary" }))
        .then(({ model }) => { settingsModel = typeof model === "string" && model.trim() && model.length <= 200 ? model : undefined; })
        .catch(() => {});
      const withModels = (catalog?: ChatCommandCatalog): WorkspaceCatalog | undefined =>
        catalog || models ? { ...(catalog ?? FAILED_COMMANDS), models, settingsModel, ultracodeAvailable } : undefined;
      const structured = Promise.all([commandLookup, modelLookup, settingsLookup]).then(async () => {
        await ultracodeLookup;
        return withModels(reportedCommands);
      }).catch(() => undefined);
      const discovery = structured.then(async (catalog) => {
        if (catalog) return await verifyCurrent() ? catalog : undefined;
        const initialized = await init.promise;
        await ultracodeLookup;
        return withModels(initialized);
      });
      const result = await Promise.race([discovery, ended.then((keepResults) => {
        if (keepResults) deadlineCatalog = withModels(reportedCommands ?? fallback);
        return undefined;
      })]);
      if (invalidWorkspace) return;
      if (result || !deadlineCatalog) return result;
    } catch {
      return fallback;
    } finally {
      cancelDeadline();
      deadline.resolve();
      abort.abort();
      try { await handle?.close(); }
      finally { if (privateFolder) await rm(privateFolder, { recursive: true, force: true }).catch(() => {}); }
    }
    // Close the query at the deadline, then check that its workspace still owns the partial result.
    return await verify().catch(() => false) ? deadlineCatalog : undefined;
  }

  private entry(cwd: string) {
    return cwd === USER_CATALOG ? this.user : this.cache.get(cwd);
  }

  private save(cwd: string, catalog: WorkspaceCatalog, retryDelay: number) {
    this.evict(cwd);
    if (this.cache.size >= WORKSPACE_LIMIT) this.evict(this.cache.keys().next().value!);
    this.cache.set(cwd, { catalog, retryDelay, updated: this.clock.now(), expire: this.clock.after(RETENTION_MS, () => this.evict(cwd)) });
  }

  private evict(cwd: string) {
    this.cache.get(cwd)?.expire?.();
    this.cache.delete(cwd);
  }
}
