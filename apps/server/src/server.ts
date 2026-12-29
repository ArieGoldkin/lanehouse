import { rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { HealthResponse } from "@lanehouse/contracts";
import { BROWSER_APP_PATH, BROWSER_SESSION_PATH, BROWSER_SIGNED_OUT_PATH, DICTATION_PATH, PROTOCOL_VERSION, STARTING_PROJECT_HEADER, SUBPROTOCOL } from "../../../packages/contracts/src/index.ts";
import { version } from "../../../package.json";
import { LaunchAuth, message, RESPONSE_HEADERS } from "./auth.ts";
import { CommandService, type CommandOptions } from "./commands.ts";
import { ConnectionHub, type SocketData } from "./connection.ts";
import { buildDictation, Dictation } from "./dictation.ts";
import { LOOPBACK } from "./discovery.ts";
import { HolderProjection, type HolderPort } from "./holder.ts";
import { acquireLaunchLock, acquireOwnerLock, LaunchLockBusy, ServerAlreadyRunning } from "./owner.ts";
import { SIGNED_OUT_COPY_PATH, SIGNED_OUT_COPY_SCRIPT } from "./signed-out-page.ts";
import { StateStore } from "./store.ts";
import { prepareStateDirectory, readLiveLaunchState, removeStaleLaunchState, removeStalePairingRedirects, writeLaunchState } from "./state.ts";
import { InstalledClaude } from "./agents/claude/sdk.ts";
import { AgentIdentities, BIN_ENV, withAgentIdentity } from "./lanes/identity.ts";
import { writeShim } from "./lanes/shim.ts";
import { AGENT_API_PATH, AGENT_BODY_BYTES, agentApi } from "./lanes/api.ts";
import { LaneService } from "./lanes/service.ts";
import { ClaudeProcesses } from "./agents/claude/process.ts";
import { codexChatOptions } from "./agents/codex/options.ts";
import { cleanupPushDirectories } from "./push.ts";
import { releaseCheck } from "./release-check.ts";

export const DEFAULT_PORT = 47200;
const PORT_COUNT = 20;
// Only the agent route reads a body (up to its own limit); every other route refuses one over 1 KiB, as before.
const BODY_BYTES = 1024;

interface ServerOptions {
  stateDir: string;
  webRoot: string;
  preview?: boolean;
  portBase?: number;
  portLimit?: number;
  holder?: HolderPort;
  loginShellPath?: string;
  terminalEnvironment?: Record<string, string>;
  // Run Codex chats with the installed `codex` (bin.ts); tests inject commands.codexChat instead.
  codexChats?: boolean;
  pathFallback?: boolean;
  requireHolder?: boolean;
  commands?: CommandOptions;
  prepareWeb?: () => Promise<void>;
  storeLimits?: ConstructorParameters<typeof StateStore>[1];
  desktopUpdate?: string;
  browserSessionNow?: () => number;
  dictation?: true | (() => Promise<readonly string[] | undefined>);
  update?: { checkout: string; stopped?: (code?: number) => void; opening?: () => void; fetch?: typeof fetch };
}

function takeLaunchLock(stateDir: string) {
  try {
    return acquireLaunchLock(stateDir, { busyTimeoutMs: 250 });
  } catch (error) {
    throw error instanceof ServerAlreadyRunning ? new LaunchLockBusy() : error;
  }
}

export async function startServer({
  stateDir, webRoot, portBase: requestedBase, portLimit: requestedLimit, preview = true,
  holder, loginShellPath, terminalEnvironment, pathFallback, requireHolder, commands, storeLimits, prepareWeb, codexChats,
  browserSessionNow = Date.now, dictation, update, desktopUpdate,
}: ServerOptions) {
  const portBase = requestedBase ?? DEFAULT_PORT;
  const portLimit = requestedLimit ?? portBase + PORT_COUNT - 1;
  const explicitRange = requestedBase !== undefined || requestedLimit !== undefined;
  if (!Number.isInteger(portBase) || !Number.isInteger(portLimit) ||
      portBase < 1 || portLimit < portBase || portLimit > 65535) {
    throw new Error("Invalid port range");
  }
  await prepareStateDirectory(stateDir);
  // Give a reader of the owner lock file time to release its shared lock.
  const releaseOwner = acquireOwnerLock(stateDir, { busyTimeoutMs: 250 });
  let releaseLaunch: (() => void) | undefined;
  const release = () => {
    try {
      releaseLaunch?.();
    } finally {
      releaseOwner();
    }
  };
  let store: StateStore | undefined;
  let server: Bun.Server<SocketData> | undefined;
  let closeRuntime: (() => Promise<void>) | undefined;
  try {
    removeStaleLaunchState(stateDir);
    // Discovery trusts a record only while this lock is held, so take it only once the stale record is gone.
    releaseLaunch = takeLaunchLock(stateDir);
    await cleanupPushDirectories(stateDir);
    await prepareWeb?.();
    removeStalePairingRedirects(stateDir);
    store = new StateStore(stateDir, storeLimits, update?.opening, desktopUpdate);
    store.maintain(Date.now(), browserSessionNow());
    const auth = new LaunchAuth(store, stateDir, (session) => hub.revokeSession(session), pathFallback, browserSessionNow, preview);
    const projection = new HolderProjection(store, holder);
    const processes = new ClaudeProcesses(stateDir);
    // Claude and Codex chats find this server through LANEHOUSE_URL once it listens.
    const serverUrl = () => server?.url.href;
    const installed = new InstalledClaude(processes, { loginShellPath, serverUrl });
    // Each chat's identity and the `lanehouse` command it finds on its PATH (lanes/identity.ts, lanes/shim.ts).
    const identities = new AgentIdentities(store, stateDir);
    writeShim(identities.binDirectory);
    const terminalCwd = userInfo().homedir;
    const service = new CommandService(store, projection, auth.launchId, {
      ...commands, agent: commands?.agent, claude: withAgentIdentity(commands?.claude ?? installed, identities),
      revokeAgentIdentity: (agentId) => identities.renew(agentId),
      agentIdentity: commands?.agentIdentity ?? ((agentId) => {
        const env = identities.environment(agentId);
        return { env, ...(env[BIN_ENV] && { pathPrefix: env[BIN_ENV] }) };
      }),
      // A Codex chat runs on its own app server, with the chat's identity in its env.
      codexChat: commands?.codexChat ?? (!codexChats ? undefined : codexChatOptions(stateDir, terminalEnvironment ?? process.env, (agentId) => identities.environment(agentId),
        serverUrl)),
      // ACP reaches the server only through the injected fixture profile for now.
      acpTest: commands?.acpTest,
      claudeTerminal: commands?.claudeTerminal ?? (() => installed.terminalLaunch(terminalCwd, terminalEnvironment)),
      resolveClaudeExecutable: commands?.resolveClaudeExecutable ?? (commands?.claude ? undefined : () => installed.resolveExecutable()),
      chatRecoveryBlocked: () => processes.blocked,
      worktreesRoot: commands?.worktreesRoot ?? join(stateDir, "worktrees"),
      pushEnvironment: commands?.pushEnvironment ?? terminalEnvironment,
    });
    const speechBuild = new AbortController();
    const hub = new ConnectionHub(store, projection, service, auth.launchId,
      (session) => auth.hasSession(session), browserSessionNow,
      new Dictation(dictation === true ? buildDictation(stateDir, speechBuild.signal) : dictation?.(),
        dictation === true ? speechBuild.signal : undefined));
    // A closed chat loses its identity: its token file is removed and its calls get 401.
    let sweeping = false;
    let sweepStopped = false;
    const unsweep = store.subscribe(() => {
      if (sweeping) return;
      sweeping = true;
      queueMicrotask(() => { sweeping = false; if (!sweepStopped) identities.sweep(); });
    });
    identities.sweep();
    identities.rotate();
    const close = closeRuntime = async () => {
      speechBuild.abort();
      auth.close();
      sweepStopped = true;
      lanes.stop();
      unsweep();
      hub.close();
      projection.close();
      await service.close();
    };
    const savedPort = explicitRange ? null : store.appPort();
    const lanes = new LaneService(store, service, auth.launchId, commands?.chatClock, true);
    service.laneCards = lanes;
    const checkRelease = update && releaseCheck(stateDir, version, update.fetch);
    const http = createHttp(webRoot, auth, hub, service, (request, listener) =>
      agentApi(request, identities, lanes, () => listener.timeout(request, 0)), checkRelease,
    update && ((request) => {
      if (!auth.isLauncher(request) || request.headers.get("x-lanehouse-checkout") !== encodeURIComponent(update.checkout)) {
        return message(403, "This launcher does not own the running server");
      }
      if (service.updateBusy || lanes.updateBusy) return message(409, "A chat, lane, push or merge is active. Finish it before updating.");
      if (request.method === "GET") return message(200, "Idle");
      if (request.method !== "POST") return message(405, "Method not allowed");
      ready = false;
      void launch.stop().then(() => update.stopped?.(), (error) => {
        console.error(error);
        update.stopped?.(1);
      });
      return message(202, "Stopping");
    }));
    let ready = false;
    const listener = listen(portBase, portLimit, savedPort,
      (request, listener) => ready ? http(request, listener) : message(503, "Server starting"), hub.handlers);
    server = listener;
    await processes.recover();
    await projection.start(requireHolder);
    await service.recover();
    await lanes.recover();
    store.saveAppPort(listener.port!);
    const url = listener.url.href;
    const token = auth.token;
    const stateFile = await writeLaunchState(stateDir, {
      url, token, pid: process.pid, version, protocol: PROTOCOL_VERSION, checkout: update?.checkout,
    });
    const database = store;
    let stopping: Promise<void> | undefined;
    const launch = {
      url,
      token,
      port: Number(listener.port),
      stop() {
        return stopping ??= (async () => {
          try {
            await close();
            await new Promise<void>((resolve) => setImmediate(resolve));
            await stopListener(listener);
            const current = await readLiveLaunchState(stateDir);
            if (current?.pid === process.pid && current.token === token) await rm(stateFile, { force: true });
          } finally {
            try {
              database.close();
            } finally {
              release();
            }
          }
        })();
      },
    };
    ready = true;
    return launch;
  } catch (error) {
    try {
      await closeRuntime?.();
      if (server) await stopListener(server);
      store?.close();
    } finally {
      release();
    }
    throw error;
  }
}

async function stopListener(server: Bun.Server<SocketData>) {
  // Bun 1.3.14 can leave this promise pending after a server-initiated WebSocket close.
  // stop(true) closes the acceptor, and the hub has already disposed every application peer.
  // https://github.com/oven-sh/bun/issues/36223
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([server.stop(true), new Promise<void>((resolve) => {
      deadline = setTimeout(resolve, 500);
    })]);
  } finally {
    clearTimeout(deadline);
  }
}

function listen(
  portBase: number,
  portLimit: number,
  savedPort: number | null,
  fetch: (request: Request, server: Bun.Server<SocketData>) => Response | Promise<Response> | undefined,
  websocket: Bun.WebSocketHandler<SocketData>,
) {
  for (let port = savedPort ?? portBase; port <= (savedPort ?? portLimit); port++) {
    try {
      return Bun.serve<SocketData>({
        hostname: LOOPBACK, port, development: false, reusePort: false, maxRequestBodySize: AGENT_BODY_BYTES, fetch, websocket,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
  if (savedPort !== null) {
    throw new Error(`Lanehouse needs saved port ${savedPort}. Free that port and restart, or choose another range with --port-base and optionally --port-limit.`);
  }
  throw new Error(`No free loopback port in ${portBase}–${portLimit}`);
}

function createHttp(webRoot: string, auth: LaunchAuth, hub: ConnectionHub, commands: CommandService,
  agents: (request: Request, server: Bun.Server<SocketData>) => Promise<Response>,
  release?: ReturnType<typeof releaseCheck>, update?: (request: Request) => Response) {
  const startedAt = performance.now();
  return (request: Request, server: Bun.Server<SocketData>) => {
    if (!auth.active) return message(503, "Server stopped");
    const host = server.url.host;
    const url = URL.parse(request.url);
    if (!url?.pathname.startsWith("/")) return message(400, "Bad request");
    const path = url.pathname;
    if (path !== AGENT_API_PATH && Number(request.headers.get("content-length") ?? 0) > BODY_BYTES) {
      return message(413, "Request too large");
    }
    const speech = path === DICTATION_PATH;
    const surface = path === "/ws" || speech ? "websocket" : path === "/api/ws-ticket" ? "ticket" : "http";
    const denied = auth.checkBoundary(request, host, surface);
    if (denied) return denied;
    if (surface === "websocket") {
      return auth.upgrade(request, url, speech ? hub.speech?.hasCapacity() === true : hub.hasCapacity(), (session) => server.upgrade(request, {
        headers: { "sec-websocket-protocol": SUBPROTOCOL },
        data: { launchId: auth.launchId, session, ...(speech && { speech: true }) },
      }), speech);
    }
    if (surface === "ticket") return auth.issueTicket(request, `http://${host}`);
    // Agents call with their own identity token, checked by the agent API; the launch token is not accepted there.
    if (path === AGENT_API_PATH) return agents(request, server).catch(() => message(500, "Agent request failed"));
    try {
      const origin = `http://${host}`;
      const port = Number(server.port);
      if (path === BROWSER_SIGNED_OUT_PATH) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return message(405, "Method not allowed", { allow: "GET, HEAD" });
        }
        return auth.signedOutResponse();
      }
      if (path === SIGNED_OUT_COPY_PATH) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return message(405, "Method not allowed", { allow: "GET, HEAD" });
        }
        return message(200, request.method === "HEAD" ? "" : SIGNED_OUT_COPY_SCRIPT, {
          "content-type": "text/javascript; charset=utf-8",
        });
      }
      if (path === "/api/launch/code") return issuePairing(request, origin, url.searchParams.get("print") === "1", auth, commands);
      if (path === BROWSER_SESSION_PATH) return auth.exchangeSession(request, origin, port);
      if (path === "/api/session/sign-out") return auth.signOut(request, origin, port);
      if ((path === "/app" || path === "/app/") && (request.method === "GET" || request.method === "HEAD")) {
        return message(308, "", {
          location: BROWSER_APP_PATH,
          "set-cookie": `lanehouse_${port}=; Max-Age=0; Path=/app/; HttpOnly; SameSite=Strict`,
        });
      }
      const pairing = path === "/pair" || path.startsWith("/pair/");
      const launchPath = /^\/pair\/([A-Za-z0-9_-]{43})(\/.*)?$/.exec(path);
      const appPath = path.startsWith(BROWSER_APP_PATH) ? path.slice(BROWSER_APP_PATH.length - 1) : undefined;
      const app = appPath === "/" || /^\/assets\/[\w.-]+$/.test(appPath ?? "");
      const unauthorized = app ? auth.authorizeApp(request, port) :
        pairing ? auth.authorizePairing(launchPath?.[1], request, path === "/pair/" && url.search === "?used") :
        auth.authorizeHttp(request);
      if (unauthorized) {
        if (launchPath && (launchPath[2] === undefined || launchPath[2] === "/") && browserNavigation(request)) {
          const used = unauthorized.headers.get("x-lanehouse-pairing") === "used";
          return message(303, "", { location: used ? "/pair/?used" : "/pair/" });
        }
        return unauthorized;
      }
      if (path === "/api/update" && update) return update(request);
      if (path === "/api/release" && release && ["GET", "PUT"].includes(request.method)) {
        const enabled = url.searchParams.get("enabled");
        if (request.method === "PUT" && enabled !== "true" && enabled !== "false") return message(400, "Choose true or false");
        return release(request.method === "PUT" ? enabled === "true" : undefined)
          .then((state) => Response.json(state, { headers: RESPONSE_HEADERS }), () => message(503, "Release check unavailable"));
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        return message(405, "Method not allowed", { allow: "GET, HEAD" });
      }
      if (path === "/api/health") {
        const health: HealthResponse = { version, uptime: (performance.now() - startedAt) / 1000 };
        return Response.json(health, { headers: RESPONSE_HEADERS });
      }
      return serveWebFile(app ? appPath : launchPath?.[2], webRoot);
    } catch {
      return signInUnavailable();
    }
  };
}

function browserNavigation(request: Request) {
  return request.method === "GET" && (request.headers.get("sec-fetch-mode") === "navigate" ||
    request.headers.get("accept")?.includes("text/html"));
}

async function issuePairing(request: Request, origin: string, print: boolean, auth: LaunchAuth, commands: CommandService) {
  try {
    const denied = auth.authorizeLaunchCode(request);
    if (denied) return denied;
    const hint = print ? null : request.headers.get(STARTING_PROJECT_HEADER);
    const root = hint ? decodeProjectRoot(hint) : undefined;
    const project = root ? await commands.startingProject(root) : undefined;
    return auth.issueLaunchCode(request, origin, print, project);
  } catch {
    return signInUnavailable();
  }
}

function signInUnavailable() {
  return message(503, "Browser sign-in temporarily unavailable. Try again or run lanehouse open.");
}

function decodeProjectRoot(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    // An invalid project hint can still open the app.
  }
}

async function serveWebFile(path: string | undefined, root: string): Promise<Response> {
  const filename = path === "/" ? "index.html" : path?.match(/^\/(assets\/[\w.-]+)$/)?.[1];
  if (!filename) return message(404, "Not found");

  const file = Bun.file(join(root, filename));
  if (!await file.exists()) return message(404, "Not found");
  return new Response(file, { headers: { ...RESPONSE_HEADERS, "content-type": file.type } });
}
