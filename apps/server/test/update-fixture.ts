import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireLaunchLock, acquireOwnerLock, privateUmask } from "../src/owner.ts";
import { prepareStateDirectory, writeLaunchState } from "../src/state.ts";

const arg = (name: string) => Bun.argv[Bun.argv.indexOf(name) + 1]!;
const state = arg("--state-dir");
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const fixture = join(state, "events");
await prepareStateDirectory(state);
const unlock = acquireOwnerLock(state);
const releaseLaunch = acquireLaunchLock(state);
const marker = process.env.LANEHOUSE_UPDATE_DB_MARKER;
if (marker && version === "0.2.0" && existsSync(join(state, "before-open"))) process.exit(2);
const db = privateUmask(() => new Database(join(state, "lanehouse.sqlite")));
if (marker) writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
db.exec("CREATE TABLE IF NOT EXISTS example (value TEXT); INSERT INTO example SELECT 'keep me' WHERE NOT EXISTS (SELECT 1 FROM example);");
if (version === "0.2.0") db.exec("ALTER TABLE example ADD COLUMN migrated TEXT;");
if (marker && version === "0.2.0" && existsSync(join(state, "after-open"))) process.exit(3);
if (marker && version === "0.1.0" && existsSync(join(state, "fail-restored-start"))) {
  db.exec("ALTER TABLE example ADD COLUMN failed_recovery TEXT;");
  process.exit(4);
}
const token = "x".repeat(43);
const server = Bun.serve({ hostname: "127.0.0.1", port: Number(arg("--port-base")), fetch(request) {
  if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
  if (new URL(request.url).pathname === "/api/health") return Response.json({ version, uptime: 1 });
  if (existsSync(join(state, "busy"))) return new Response("A chat is busy", { status: 409 });
  if (request.method === "POST") setTimeout(async () => {
    appendFileSync(fixture, `stop ${version}\n`);
    db.close();
    releaseLaunch();
    if (version === "0.1.0" && existsSync(join(state, "hold-owner"))) await Bun.sleep(750);
    unlock();
    process.exit(0);
  }, 0);
  if (request.method === "POST" && existsSync(join(state, "drop-stop-response"))) return new Promise<Response>(() => {});
  return new Response("Idle");
} });
await writeLaunchState(state, { url: server.url.href, token, version, pid: process.pid });
appendFileSync(fixture, `start ${version}\n`);
