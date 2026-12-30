import { Database, SQLiteError, type SQLQueryBindings } from "bun:sqlite";
import { closeSync, fsyncSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { is, parse } from "valibot";
import {
  ChatPermissionModeSchema, CONTROL_FRAME_BYTES, EntitySchema, ReceiptSchema,
  type Change, type ChatPermissionMode, type Cursor, type Entity, type Lane, type Receipt,
} from "../../../packages/contracts/src/index.ts";
import { ConversationState } from "./agents/conversation-state.ts";
import { KEPT_LANE_WORKTREE, LaneState } from "./lanes/lane-state.ts";
import { readStoredChatSettings } from "./agents/claude/settings.ts";
import { NATIVE_MODE_REVISION, roleReceiptMarker } from "./roles/notices.ts";
import { DesktopMigrationRequired, migrate, pendingMigrations } from "./migrations.ts";
import { isWithinWorkspace } from "./workspace.ts";
import { privateStateFile, privateUmask } from "./owner.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_CAP = 32;
const RECENT_ENDED_CAP = 8;
const AUDIT_CAP_PER_PARTITION = 512;
const DENIAL_BUCKET_MS = 1000;
const AUDIT_PARTITION_REASONS = new Set([
  "LAUNCH_CODE", "LAUNCH_CODE_REUSED", "BROWSER_SESSION_EXCHANGED", "BROWSER_SESSION_RENEWED",
]);
const AUDIT_PARTITION = `CASE WHEN reason IN (${
  [...AUDIT_PARTITION_REASONS].map((reason) => `'${reason}'`).join(", ")
}) THEN reason ELSE '' END`;
// A lane row is derived from its chat and its report (lanes/lane-state.ts), never stored: it has no table.
const table = {
  project: "projects", worktree: "worktrees", session: "sessions", agent: "agents",
  terminal: "terminals", request: "requests",
} satisfies Record<Exclude<Entity["entity"], "lane">, string>;

type EntityType = keyof typeof table;
type Row<Type extends EntityType> = Extract<Entity, { entity: Type }>["value"];
type PlanReturn = { mode: ChatPermissionMode; picked?: ChatPermissionMode };
type LeadBinding = { projectId: string; sessionId: string };
const openLeads = `
  FROM project_leads leads
  JOIN agents ON agents.id = leads.agent_id
  JOIN protocol_chats ON protocol_chats.agent_id = agents.id
  JOIN sessions ON sessions.id = agents.session_id
    AND sessions.project_id = leads.project_id AND sessions.worktree_id = agents.worktree_id
  WHERE sessions.closed_at IS NULL
`;
const activeLeadBindings = `SELECT leads.project_id AS projectId, sessions.id AS sessionId ${openLeads}`;
type Meta = {
  streamId: string; seq: number; prunedThrough: number; feedBytes: number; receiptTimeFloor: number;
};
type Limits = { feedCount: number; feedBytes: number; feedAgeMs: number };
export type FeedBatch = { seq: number; changes: Change[]; bytes: number };
export type StoredReceipt = {
  id: string; fingerprint: string; expiresAt: number; terminalId?: string; intent?: "start" | "stop"; receipt: Receipt;
  chatTitle?: string;
};
export type BrowserSession = { id: string; issuedAt: number; expiresAt: number };
export const BROWSER_SESSION_TTL_MS = 30 * DAY_MS;
export const BROWSER_SESSION_MAX_AGE_MS = 180 * DAY_MS;
export const BROWSER_SESSION_RENEWAL_STEP_MS = DAY_MS;

export class StateStore {
  private readonly db: Database;
  readonly conversations: ConversationState;
  readonly lanes: LaneState;
  private readonly listeners = new Set<() => void>();
  private readonly limits: Limits;
  private readonly denialReasons = new Set<string>();
  private readonly pendingDenialCounts = new Map<string, number>();
  private denialBucket = -1;

  constructor(readonly directory: string, limits: Partial<Limits> = {}, opened?: () => void, desktopUpdate?: string) {
    this.limits = { feedCount: 10_000, feedBytes: 8 * 1024 * 1024, feedAgeMs: 2 * DAY_MS, ...limits };
    this.db = openDatabase(join(directory, "lanehouse.sqlite"), opened, desktopUpdate);
    this.conversations = new ConversationState(this.db);
    this.lanes = new LaneState(this.db);
  }

  close() {
    this.listeners.clear();
    try {
      this.flushDenialCounts();
    } finally {
      this.db.close();
    }
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  appPort() {
    return this.db.query<{ port: number | null }, []>("SELECT app_port AS port FROM app_meta").get()!.port;
  }

  saveAppPort(port: number) {
    this.db.transaction(() => {
      const previousPort = this.appPort();
      if (previousPort === port) return;
      if (previousPort !== null) {
        this.db.run("UPDATE browser_sessions SET revoked = 1 WHERE revoked = 0");
      }
      this.db.run("UPDATE app_meta SET app_port = ?", [port]);
    })();
  }

  browserSession(digest: string, now: number) {
    return this.db.query<BrowserSession & { proofDigest: string }, [string, number]>(`
      SELECT id, issued_at AS issuedAt, expires_at AS expiresAt, proof_digest AS proofDigest FROM browser_sessions
      WHERE digest = ? AND proof_digest IS NOT NULL AND revoked = 0 AND expires_at > ?
    `).get(digest, now);
  }

  createBrowserSession(digest: string, proofDigest: string, session: BrowserSession) {
    this.db.transaction(() => {
      this.db.run("INSERT INTO browser_sessions (id, digest, proof_digest, issued_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        [session.id, digest, proofDigest, session.issuedAt, session.expiresAt]);
      this.audit("http", "allow", "LAUNCH_REDEEMED");
    })();
  }

  renewBrowserSession(session: BrowserSession, now: number): BrowserSession | null {
    const expiresAt = Math.min(now + BROWSER_SESSION_TTL_MS, session.issuedAt + BROWSER_SESSION_MAX_AGE_MS);
    const latestRenewableExpiry = expiresAt - BROWSER_SESSION_RENEWAL_STEP_MS;
    if (session.expiresAt > latestRenewableExpiry) return session;
    return this.db.transaction(() => {
      const renewed = this.db.query<BrowserSession, [number, string, number, number]>(`
        UPDATE browser_sessions SET expires_at = ?
        WHERE id = ? AND revoked = 0 AND expires_at > ? AND expires_at <= ?
        RETURNING id, issued_at AS issuedAt, expires_at AS expiresAt
      `).get(expiresAt, session.id, now, latestRenewableExpiry);
      if (renewed) {
        this.audit("http", "allow", "BROWSER_SESSION_RENEWED");
        return renewed;
      }
      return this.db.query<BrowserSession, [string, number]>(`
        SELECT id, issued_at AS issuedAt, expires_at AS expiresAt FROM browser_sessions
        WHERE id = ? AND revoked = 0 AND expires_at > ?
      `).get(session.id, now);
    }).immediate();
  }

  revokeBrowserSession(id: string, signOut: boolean) {
    this.db.transaction(() => {
      this.db.run("UPDATE browser_sessions SET revoked = 1 WHERE id = ?", [id]);
      if (signOut) this.audit("http", "allow", "BROWSER_SIGNED_OUT");
    })();
  }

  head(): Meta {
    return this.db.query<Meta, []>(`
      SELECT stream_id AS streamId, head AS seq, pruned_through AS prunedThrough,
        feed_bytes AS feedBytes, receipt_time_floor AS receiptTimeFloor FROM app_meta
    `).get()!;
  }

  snapshot(): { cursor: Cursor; rows: Entity[] } {
    return this.db.transaction(() => {
      const { streamId, seq } = this.head();
      return { cursor: { streamId, afterSeq: seq }, rows: [...this.roster().values()] };
    })();
  }

  changes(afterSeq: number, limit: number, throughSeq = Number.MAX_SAFE_INTEGER): FeedBatch[] {
    return this.db.query<{ seq: number; bytes: number; body: string }, [number, number, number]>(
      "SELECT seq, bytes, body FROM change_feed WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?",
    ).all(afterSeq, throughSeq, limit).map(({ seq, bytes, body }) => ({ seq, bytes, changes: JSON.parse(body) }));
  }

  changeBytes(afterSeq: number, throughSeq: number): number {
    return this.db.query<{ bytes: number }, [number, number]>(
      "SELECT coalesce(sum(bytes), 0) AS bytes FROM change_feed WHERE seq > ? AND seq <= ?",
    ).get(afterSeq, throughSeq)!.bytes;
  }

  write<T>(action: () => T, afterCommit?: (result: T) => void): T {
    if (this.db.inTransaction) throw new Error("Nested metadata writes are unsupported");
    const { result, publish } = this.db.transaction(() => {
      const prior = this.roster();
      const result = action();
      if (result instanceof Promise) throw new Error("Metadata writes must be synchronous");
      const changes = rosterChanges(prior, this.roster());
      if (changes.length) this.append(changes, Date.now());
      return { result, publish: changes.length > 0 };
    }).immediate();
    try {
      afterCommit?.(result);
    } finally {
      if (publish) {
        for (const wake of this.listeners) {
          try { wake(); } catch { /* Readers also pull the committed tail on their next tick. */ }
        }
      }
    }
    return result;
  }

  put(input: Entity, planReturn?: PlanReturn): void {
    if (!this.db.inTransaction) throw new Error("Entity writes require a metadata transaction");
    // Outside the try, so this message is not replaced by the generic one below.
    if (input.entity === "lane") throw new Error("A lane is derived, never stored");
    let row: Exclude<Entity, { entity: "lane" }>;
    try {
      const parsed = parse(EntitySchema, input);
      if (parsed.entity === "lane") throw new Error("A lane is derived, never stored");
      row = parsed;
    } catch {
      throw new Error("Invalid entity metadata");
    }
    const savedPlan = row.entity === "session" && row.value.chatSettings?.mode === "plan"
      ? planReturn ?? this.planReturn(row.value.id) : undefined;
    const body = JSON.stringify(savedPlan && row.entity === "session"
      ? { ...row.value, chatSettings: { ...row.value.chatSettings, planReturn: savedPlan } } : row.value);
    const fields = metadataFields(row, body);
    const list = Object.keys(fields);
    this.db.run(`
      INSERT INTO ${table[row.entity]} (${list.join(", ")})
      VALUES (${list.map(() => "?").join(", ")})
      ON CONFLICT(id) DO UPDATE SET ${list.slice(1).map((key) => `${key}=excluded.${key}`).join(", ")}
    `, Object.values(fields));
  }

  get<Type extends EntityType>(type: Type, id: string): Row<Type> | undefined {
    return this.select(type, "WHERE id = ?", [id])[0];
  }

  // Private part of the session JSON, omitted by the chat settings reader used for the roster.
  planReturn(id: string): PlanReturn | undefined {
    const saved = this.db.query<{ mode: unknown; picked: unknown }, [string]>(`SELECT
      json_extract(body, '$.chatSettings.planReturn.mode') AS mode,
      json_extract(body, '$.chatSettings.planReturn.picked') AS picked FROM sessions WHERE id = ?`).get(id);
    if (is(ChatPermissionModeSchema, saved?.mode) && saved.mode !== "plan") {
      return { mode: saved.mode, ...(is(ChatPermissionModeSchema, saved.picked) && { picked: saved.picked }) };
    }
  }

  sessionCount(): number {
    return this.db.query<{ count: number }, []>("SELECT count(*) AS count FROM sessions WHERE closed_at IS NULL").get()!.count;
  }

  activeTerminals(): Row<"terminal">[] {
    return this.select("terminal", "WHERE ended_at IS NULL");
  }

  terminalForAgent(agentId: string): Row<"terminal"> | undefined {
    return this.select("terminal", "WHERE agent_id = ? LIMIT 1", [agentId])[0];
  }

  findProject(root: string): Row<"project"> | undefined {
    return this.select("project", "WHERE root = ?", [root])[0];
  }

  ensureProject(root: string): Row<"project"> {
    const existing = this.findProject(root);
    if (existing) return existing;
    const project = { id: crypto.randomUUID(), root };
    this.put({ entity: "project", value: project });
    return project;
  }

  projectLeadSession(projectId: string): Row<"session"> | undefined {
    const binding = this.db.query<LeadBinding, [string]>(activeLeadBindings + " AND leads.project_id = ?").get(projectId);
    if (binding) return this.get("session", binding.sessionId);
  }

  conversationAgent(sessionId: string, worktreeId: string): Row<"agent"> | undefined {
    return this.select("agent", `WHERE session_id = ? AND worktree_id = ?
      AND id IN (SELECT agent_id FROM protocol_chats) ORDER BY id LIMIT 1`, [sessionId, worktreeId])[0];
  }

  setProjectLead(projectId: string, agentId: string | null) {
    if (!this.db.inTransaction) throw new Error("Lead binding requires a metadata transaction");
    // A chat that loses the lead hears an explicit not-lead notice, even if it never got to hear it led:
    // its told record is set to that lead revision, so the next notice due to it is the not-lead one. The write also
    // changes the record under a notice still waiting for delivery, so that delivery does not overwrite it.
    const previous = this.db.query<{ agentId: string | null; revision: number }, [string]>(
      "SELECT agent_id AS agentId, revision FROM project_leads WHERE project_id = ?").get(projectId);
    if (previous?.agentId && previous.agentId !== agentId) {
      const marker = roleReceiptMarker(this.roleTold(previous.agentId)?.revision ?? 0);
      this.saveRoleTold(previous.agentId, { role: "lead", projectId, revision: previous.revision + marker });
    }
    // Make, replace and stop each bump the revision; a stop keeps the row with no agent so the count goes on.
    if (agentId === null) {
      this.db.run("UPDATE project_leads SET agent_id = NULL, revision = revision + 1 WHERE project_id = ?", [projectId]);
    } else {
      this.db.run(`
        INSERT INTO project_leads (project_id, agent_id, revision) VALUES (?, ?, 1)
        ON CONFLICT(project_id) DO UPDATE SET agent_id = excluded.agent_id, revision = project_leads.revision + 1
      `, [projectId, agentId]);
    }
  }

  // The project this chat leads now, through an open lead binding, with the lead revision.
  leadRole(agentId: string): { projectId: string; revision: number } | undefined {
    return this.db.query<{ projectId: string; revision: number }, [string]>(
      `SELECT leads.project_id AS projectId, leads.revision AS revision ${openLeads} AND leads.agent_id = ?`,
    ).get(agentId) ?? undefined;
  }

  // What a role notice about this project needs: its root, lead revision and current lead's title.
  projectLeadState(projectId: string): { root: string; revision: number; leadTitle?: string } | undefined {
    const project = this.get("project", projectId);
    if (!project) return;
    const row = this.db.query<{ revision: number; agentId: string | null }, [string]>(
      "SELECT revision, agent_id AS agentId FROM project_leads WHERE project_id = ?").get(projectId);
    // The lead named in the binding, even if its chat closed since: it replaced the old lead, the user did not stop it.
    const agent = row?.agentId ? this.get("agent", row.agentId) : undefined;
    const lead = agent ? this.get("session", agent.sessionId) : undefined;
    return { root: project.root, revision: row?.revision ?? 0, ...(lead && { leadTitle: lead.title }) };
  }

  roleTold(agentId: string): { role: "none" | "lead" | "lane"; projectId: string | null; revision: number } | undefined {
    return this.db.query<{ role: "none" | "lead" | "lane"; projectId: string | null; revision: number }, [string]>(
      "SELECT role, project_id AS projectId, revision FROM protocol_chat_role_told WHERE agent_id = ?",
    ).get(agentId) ?? undefined;
  }

  recordNativeMode(agentId: string) {
    const told = this.roleTold(agentId) ?? { role: "none" as const, projectId: null, revision: 0 };
    const marker = roleReceiptMarker(told.revision);
    if (marker !== NATIVE_MODE_REVISION) {
      this.saveRoleTold(agentId, { ...told, revision: told.revision - marker + NATIVE_MODE_REVISION });
    }
  }

  // With `expected`, saves only if the record is still what was read then (null: no record), and returns whether it
  // saved: a delivery acknowledged late must not overwrite a lead change made since its notice was chosen.
  saveRoleTold(agentId: string, told: { role: "none" | "lead" | "lane"; projectId: string | null; revision: number },
    expected?: { role: "none" | "lead" | "lane"; projectId: string | null; revision: number } | null): boolean {
    if (expected !== undefined) {
      const current = this.roleTold(agentId) ?? null;
      const same = current === expected || (!!current && !!expected && current.role === expected.role
        && current.projectId === expected.projectId && current.revision === expected.revision);
      if (!same) return false;
    }
    return this.db.run(`
      INSERT INTO protocol_chat_role_told (agent_id, role, project_id, revision)
      SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM protocol_chats WHERE agent_id = ?1)
      ON CONFLICT(agent_id) DO UPDATE SET role = excluded.role, project_id = excluded.project_id,
        revision = excluded.revision
    `, [agentId, told.role, told.projectId, told.revision]).changes > 0;
  }

  findWorktree(projectId: string, root: string): Row<"worktree"> | undefined {
    return this.select("worktree", "WHERE project_id = ? AND root = ?", [projectId, root])[0];
  }

  creatingWorktrees(): Row<"worktree">[] {
    return this.select("worktree", "WHERE json_extract(body, '$.state') = 'creating' ORDER BY id");
  }

  // Rows Lanehouse created whose folder should exist, or was found gone.
  ownedWorktrees(): Row<"worktree">[] {
    return this.select("worktree", "WHERE json_extract(body, '$.origin') = 'lanehouse' AND " +
      "json_extract(body, '$.state') IN ('ready', 'missing') ORDER BY id");
  }

  openSessions(): Row<"session">[] {
    return this.select("session", "WHERE closed_at IS NULL ORDER BY id");
  }

  // Every open chat whose folder is this one or inside it, whatever row it was opened on. A Local chat
  // opened on the folder gets its own project and row, so the row's own sessions are not enough.
  openSessionsIn(folder: string): Row<"session">[] {
    return this.openSessions().filter((session) => {
      const root = this.get("worktree", session.worktreeId)?.root;
      return root !== undefined && isWithinWorkspace(folder, root);
    });
  }

  worktreeSessions(worktreeId: string): Row<"session">[] {
    return this.select("session", "WHERE worktree_id = ? ORDER BY id", [worktreeId]);
  }

  removeWorktree(id: string) {
    if (!this.db.inTransaction) throw new Error("Worktree removal requires a metadata transaction");
    this.db.run("DELETE FROM worktrees WHERE id = ? AND id NOT IN (SELECT worktree_id FROM sessions) AND " +
      "id NOT IN (SELECT worktree_id FROM terminals) AND id NOT IN (SELECT worktree_id FROM agents)", [id]);
  }

  expireAgentRequests(agentId: string) {
    this.db.run("DELETE FROM requests WHERE agent_id = ?", [agentId]);
  }

  nextOrdinal(epoch: string, admitted: number): number {
    return this.db.query<{ high_water: number }, [string, number]>(`
      INSERT INTO holder_ordinals (epoch, high_water) VALUES (?, ? + 1)
      ON CONFLICT(epoch) DO UPDATE SET high_water = max(high_water + 1, excluded.high_water)
      RETURNING high_water
    `).get(epoch, admitted)!.high_water;
  }

  receipt(id: string): StoredReceipt | undefined {
    const row = this.db.query<{ fingerprint: string; expiresAt: number; terminalId: string | null; intent: StoredReceipt["intent"]; body: string }, [string]>(
      "SELECT fingerprint, expires_at AS expiresAt, terminal_id AS terminalId, intent, body FROM command_receipts WHERE id = ?",
    ).get(id);
    if (!row) return undefined;
    const { chatTitle, ...receipt } = JSON.parse(row.body) as Receipt & { chatTitle?: string };
    return { id, fingerprint: row.fingerprint, expiresAt: row.expiresAt,
      terminalId: row.terminalId ?? undefined, intent: row.intent ?? undefined, receipt, chatTitle };
  }

  saveReceipt(row: StoredReceipt) {
    const receipt = parse(ReceiptSchema, row.receipt);
    // The candidate is private reservation data and expires as soon as the receipt settles.
    const body = receipt.status === "accepted" && row.chatTitle !== undefined
      ? { ...receipt, chatTitle: row.chatTitle } : receipt;
    this.db.run(`INSERT INTO command_receipts (id, fingerprint, expires_at, status, terminal_id, intent, body)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, body = excluded.body`,
    [row.id, row.fingerprint, row.expiresAt, receipt.status, row.terminalId ?? null, row.intent ?? null,
      JSON.stringify(body)]);
  }

  pendingReceipts(terminalId: string): StoredReceipt[] {
    return this.db.query<{ id: string }, [string]>(
      "SELECT id FROM command_receipts WHERE status = 'accepted' AND terminal_id = ?",
    ).all(terminalId).map(({ id }) => this.receipt(id)!);
  }

  pendingStopTerminals(): Row<"terminal">[] {
    return this.select("terminal", `WHERE id IN (
      SELECT terminal_id FROM command_receipts WHERE status = 'accepted' AND intent = 'stop'
    )`);
  }

  admitReceipt(now: number): { time: number; full: boolean } {
    const time = Math.max(now, this.head().receiptTimeFloor);
    this.db.run("UPDATE app_meta SET receipt_time_floor = ?", [time]);
    this.db.run("DELETE FROM command_receipts WHERE status != 'accepted' AND expires_at <= ?", [time]);
    const count = this.db.query<{ count: number }, []>("SELECT count(*) AS count FROM command_receipts").get()!.count;
    return { time, full: count >= 8192 };
  }

  audit(surface: "http" | "ticket" | "websocket", outcome: "allow" | "deny", reason: string) {
    const denialKey = `${surface}:${reason}`;
    const retentionKey = AUDIT_PARTITION_REASONS.has(reason) ? reason : "";
    const deduplicate = outcome === "deny" && reason !== "LAUNCH_CODE_REUSED";
    if (outcome === "deny") {
      const bucket = Math.floor(performance.now() / DENIAL_BUCKET_MS);
      if (this.denialBucket !== bucket) {
        this.flushDenialCounts();
        this.denialReasons.clear();
        this.denialBucket = bucket;
      }
      this.pendingDenialCounts.set(reason, (this.pendingDenialCounts.get(reason) ?? 0) + 1);
      if (deduplicate && this.denialReasons.has(denialKey)) return;
    }
    this.db.transaction(() => {
      this.db.run("INSERT INTO auth_audit (at, surface, outcome, reason, principal) VALUES (?, ?, ?, ?, ?)",
        [Date.now(), surface, outcome, reason, outcome === "allow" ? "local" : null]);
      this.db.run(`DELETE FROM auth_audit WHERE outcome = ? AND (${AUDIT_PARTITION}) = ? AND seq <= (
        SELECT seq FROM auth_audit WHERE outcome = ? AND (${AUDIT_PARTITION}) = ?
        ORDER BY seq DESC LIMIT 1 OFFSET ?)`,
      [outcome, retentionKey, outcome, retentionKey, AUDIT_CAP_PER_PARTITION]);
    })();
    if (deduplicate) this.denialReasons.add(denialKey);
  }

  maintain(now = Date.now(), browserSessionTime = now) {
    this.flushDenialCounts();
    // Through store.write, so any roster row the pruning changes is published like every other change.
    this.write(() => {
      this.admitReceipt(now);
      this.prune(now);
      this.db.run("DELETE FROM browser_sessions WHERE expires_at <= ?", [browserSessionTime]);
      // A closed lane stays while Lanehouse could still remove its worktree, so its session is kept past 30 days
      // until that worktree is removed (lanes/lane-state.ts, KEPT_LANE_WORKTREE).
      this.db.run(`DELETE FROM sessions WHERE closed_at <= ? AND id NOT IN (
        SELECT agents.session_id FROM agent_links links CROSS JOIN agents CROSS JOIN worktrees
        WHERE agents.id = links.agent_id AND worktrees.id = agents.worktree_id AND ${KEPT_LANE_WORKTREE})`,
      [new Date(now - 30 * DAY_MS).toISOString()]);
      // Keep folders Lanehouse created, so it never forgets a worktree it made on disk. A removed row has no
      // folder left, so it goes once nothing references it.
      this.db.run("DELETE FROM worktrees WHERE id NOT IN (SELECT worktree_id FROM sessions) AND " +
        "id NOT IN (SELECT worktree_id FROM terminals) AND id NOT IN (SELECT worktree_id FROM agents) AND " +
        "(coalesce(json_extract(body, '$.origin'), '') != 'lanehouse' OR " +
        "json_extract(body, '$.state') = 'removed')");
      this.db.run("DELETE FROM projects WHERE id NOT IN (SELECT project_id FROM worktrees)");
    });
    this.db.exec("PRAGMA wal_checkpoint(PASSIVE); PRAGMA incremental_vacuum(16)");
  }

  private flushDenialCounts() {
    if (!this.pendingDenialCounts.size) return;
    this.db.transaction(() => {
      for (const [reason, count] of this.pendingDenialCounts) {
        this.db.run(`INSERT INTO auth_denial_counts (reason, count) VALUES (?, ?)
          ON CONFLICT(reason) DO UPDATE SET count = count + excluded.count`, [reason, count]);
      }
    })();
    this.pendingDenialCounts.clear();
  }

  private selectIds<Type extends EntityType>(type: Type, ids: string[]): Row<Type>[] {
    return ids.length ? this.select(type, "WHERE id IN (SELECT value FROM json_each(?))", [JSON.stringify(ids)]) : [];
  }

  private select<Type extends EntityType>(type: Type, filter = "", params: SQLQueryBindings[] = []): Row<Type>[] {
    const body = type === "request" ? "json_remove(body, '$.savedQuestion', '$.savedPlan')" : "body";
    return this.db.query<{ body: string }, SQLQueryBindings[]>(
      `SELECT ${body} AS body FROM ${table[type]} ${filter}`,
    ).all(...params).map(({ body }) => {
      const value = JSON.parse(body);
      if (type === "session" && value.chatSettings !== undefined) {
        value.chatSettings = readStoredChatSettings(value.chatSettings);
      }
      return value;
    });
  }

  private roster(): Map<string, Entity> {
    const sessions = this.select("session", "WHERE closed_at IS NULL ORDER BY id");
    if (sessions.length > ACTIVE_CAP) throw new Error("Session capacity exceeded");
    const activeSession = "SELECT id FROM sessions WHERE closed_at IS NULL";
    const active = `ended_at IS NULL AND session_id IN (${activeSession})`;
    const agents = this.select("agent", `WHERE ${active} ORDER BY id`);
    const terminals = this.select("terminal", `WHERE ${active} ORDER BY id`);
    if (terminals.length > ACTIVE_CAP || agents.length > ACTIVE_CAP) throw new Error("Terminal capacity exceeded");
    const recent = this.recentEnded(activeSession);
    const lanes = this.lanes.rows();
    const liveAgents = `SELECT id FROM agents WHERE ${active}`;
    const requests = this.select("request", `WHERE agent_id IN (${liveAgents}) ORDER BY id LIMIT 129`);
    if (requests.length > 128) throw new Error("Request capacity exceeded");
    const rows: Entity[] = [
      ...this.rosterProjects(sessions, agents, terminals, recent, lanes),
      ...sessions.map((value) => ({ entity: "session" as const, value })),
      ...agents.map((value) => ({ entity: "agent" as const, value })),
      ...terminals.map((value) => ({ entity: "terminal" as const, value })),
      ...recent,
      ...requests.map((value) => ({ entity: "request" as const, value })),
      ...lanes.map((value) => ({ entity: "lane" as const, value })),
    ];
    return new Map(rows.map((row) => [rowKey(row), row]));
  }

  private recentEnded(activeSession: string): Entity[] {
    return this.db.query<{ entity: "agent" | "terminal"; body: string }, [number]>(`
      SELECT 'agent' AS entity, id, body, ended_at FROM agents
        WHERE ended_at IS NOT NULL AND session_id IN (${activeSession})
      UNION ALL
      SELECT 'terminal' AS entity, id, body, ended_at FROM terminals
        WHERE ended_at IS NOT NULL AND session_id IN (${activeSession})
      ORDER BY ended_at DESC, id LIMIT ?
    `).all(RECENT_ENDED_CAP).map(({ entity, body }) => ({ entity, value: JSON.parse(body) }));
  }

  private rosterProjects(
    sessions: Row<"session">[], agents: Row<"agent">[], terminals: Row<"terminal">[], recent: Entity[], lanes: Lane[],
  ): Entity[] {
    // A closed lane kept while its worktree can still be removed brings its worktree and project, so Remove worktree can be offered for it.
    const ids = new Set([...sessions, ...agents, ...terminals, ...lanes].map((row) => row.worktreeId));
    for (const row of recent) {
      if (row.entity === "agent" || row.entity === "terminal") ids.add(row.value.worktreeId);
    }
    // One read for all the worktrees and one for their projects, kept in the order the ids were found.
    const worktreesById = new Map(this.selectIds("worktree", [...ids]).map((row) => [row.id, row]));
    const worktrees = [...ids].map((id) => worktreesById.get(id)!);
    const projectIds = [...new Set(worktrees.map((row) => row.projectId))];
    const projectsById = new Map(this.selectIds("project", projectIds).map((row) => [row.id, row]));
    const projects = new Map(projectIds.map((id) => [id, projectsById.get(id)!]));
    const sessionsById = new Map(sessions.map((session) => [session.id, session]));
    for (const { projectId, sessionId } of this.db.query<LeadBinding, []>(activeLeadBindings).all()) {
      const project = projects.get(projectId);
      const session = sessionsById.get(sessionId);
      if (project && session) projects.set(projectId, { ...project, lead: { name: session.title, sessionId } });
    }
    return [...Array.from(projects.values(), (value) => ({ entity: "project" as const, value })),
      ...worktrees.map((value) => ({ entity: "worktree" as const, value }))];
  }

  private append(changes: Change[], now: number) {
    const { seq, feedBytes } = this.head();
    const body = JSON.stringify(changes);
    const bytes = Buffer.byteLength(body);
    if (bytes > CONTROL_FRAME_BYTES - 128) throw new Error("Changes exceed the control frame bound");
    this.db.run("INSERT INTO change_feed (seq, at, bytes, body) VALUES (?, ?, ?, ?)", [seq + 1, now, bytes, body]);
    this.db.run("UPDATE app_meta SET head = ?, feed_bytes = ?", [seq + 1, feedBytes + bytes]);
    this.prune(now);
  }

  private prune(now: number) {
    const meta = this.head();
    const aged = this.db.query<{ seq: number | null }, [number]>(
      "SELECT max(seq) AS seq FROM change_feed WHERE at <= ?",
    ).get(now - this.limits.feedAgeMs)?.seq;
    let cut = Math.max(meta.prunedThrough, meta.seq - this.limits.feedCount, aged ?? 0);
    let removed = this.db.query<{ bytes: number }, [number]>(
      "SELECT coalesce(sum(bytes), 0) AS bytes FROM change_feed WHERE seq <= ?",
    ).get(cut)!.bytes;
    while (meta.feedBytes - removed > this.limits.feedBytes) {
      const oldest = this.db.query<{ seq: number; bytes: number }, [number]>(
        "SELECT seq, bytes FROM change_feed WHERE seq > ? ORDER BY seq LIMIT 1",
      ).get(cut)!;
      cut = oldest.seq;
      removed += oldest.bytes;
    }
    if (cut === meta.prunedThrough) return;
    this.db.run("DELETE FROM change_feed WHERE seq <= ?", [cut]);
    this.db.run("UPDATE app_meta SET pruned_through = ?, feed_bytes = ?", [cut, meta.feedBytes - removed]);
  }
}

function openDatabase(path: string, opened?: () => void, desktopUpdate?: string): Database {
  const paths = [path, `${path}-wal`, `${path}-shm`, `${path}-journal`];
  const existing = privateStateFile(path);
  for (const file of paths) privateStateFile(file);
  return privateUmask(() => {
    const db = new Database(path, { create: true, strict: true });
    try {
      opened?.();
      if (desktopUpdate && existing && pendingMigrations(db).length) {
        if (desktopUpdate !== "approved") throw new DesktopMigrationRequired("The desktop must approve this database update.");
        backupForDesktopUpdate(db, dirname(path));
      }
      db.exec("PRAGMA busy_timeout=250; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA auto_vacuum=INCREMENTAL");
      migrate(db);
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
      db.run("UPDATE app_meta SET singleton = 1");
      for (const file of paths) privateStateFile(file, file === path);
      return db;
    } catch (error) {
      db.close();
      if (error instanceof SQLiteError && (error.code === "SQLITE_NOTADB" || error.code?.startsWith("SQLITE_CORRUPT"))) {
        throw new Error("Local database is corrupt. Move the database and its sidecar files aside, then restart.");
      }
      throw error;
    }
  });
}

function backupForDesktopUpdate(db: Database, state: string) {
  const folder = mkdtempSync(join(state, "desktop-backup-"));
  const backup = join(folder, "lanehouse.sqlite");
  try {
    db.run("VACUUM INTO ?", [backup]);
    privateStateFile(backup, true);
    for (const path of [backup, folder, state]) {
      const fd = openSync(path, "r");
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

function metadataFields(row: Exclude<Entity, { entity: "lane" }>, body: string): Record<string, SQLQueryBindings> {
  const base = { id: row.value.id, body };
  switch (row.entity) {
    case "project": return { ...base, root: row.value.root };
    case "worktree": return { ...base, project_id: row.value.projectId, root: row.value.root };
    case "session": return { ...base, project_id: row.value.projectId, worktree_id: row.value.worktreeId,
      closed_at: row.value.closedAt ?? null, updated_at: row.value.updatedAt };
    case "agent": return { ...base, session_id: row.value.sessionId, worktree_id: row.value.worktreeId,
      ended_at: row.value.status.value === "exited" ? row.value.status.observedAt : null };
    case "terminal": return { ...base, session_id: row.value.sessionId, worktree_id: row.value.worktreeId,
      holder_epoch: row.value.holderEpoch, spawn_ordinal: row.value.spawnOrdinal,
      agent_id: row.value.agentId ?? null, ended_at: row.value.exit?.observedAt ?? null };
    case "request": return { ...base, agent_id: row.value.agentId, turn_id: row.value.turnId ?? null };
  }
}

function rowKey(row: Entity): string {
  return `${row.entity}:${row.value.id}`;
}

function rosterChanges(prior: Map<string, Entity>, next: Map<string, Entity>): Change[] {
  const changes: Change[] = [];
  for (const [key, row] of next) {
    if (JSON.stringify(prior.get(key)) !== JSON.stringify(row)) changes.push({ kind: "upsert", row });
  }
  for (const [key, row] of [...prior].reverse()) {
    if (!next.has(key)) changes.push({ kind: "remove", entity: row.entity, id: row.value.id });
  }
  return changes;
}
