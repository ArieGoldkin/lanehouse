import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationState } from "../src/agents/conversation-state.ts";
import { DesktopMigrationRequired, migrate, migrations } from "../src/migrations.ts";
import { acquireOwnerLock } from "../src/owner.ts";
import { StateStore } from "../src/store.ts";
import type { Entity } from "../../../packages/contracts/src/index.ts";

const projectId = "9266c971-300a-43d3-8998-8e7e9b5e945c";
const worktreeId = "9266c971-300a-43d3-8998-8e7e9b5e945d";
const sessionId = "9266c971-300a-43d3-8998-8e7e9b5e945e";
const date = "2026-12-02T01:02:03.000Z";
const initialRows: Entity[] = [
  { entity: "project", value: { id: projectId, root: "/project" } },
  { entity: "worktree", value: { id: worktreeId, projectId, root: "/project" } },
  { entity: "session", value: {
    id: sessionId, projectId, worktreeId, title: "Shell", createdAt: date, updatedAt: date,
  } },
];

// Keep the SQL fingerprints recorded by the original versions.
const migrationHistory = [
  { version: 1, name: "initial_metadata", checksum: "14406f2c252b2b29f5da9853f37f37e6554986a08274625fc618184a7afd1064" },
  { version: 2, name: "auth_denial_counts", checksum: "f198c950dcaca4a8556b7879241671cf6917bfe1556ab4e2495baf75e88d59c1" },
  { version: 3, name: "remember_browser", checksum: "e61d8de32629d3a8e823233b394300af5045935dcfc15fd6ccf523a9a39f2136" },
  { version: 4, name: "browser_page_proof", checksum: "7977f680bae1c08f06449204b53bafff54e361bd1c3aaea5a1354e551a16da0c" },
  { version: 5, name: "protocol_chats", checksum: "ec65efaf983e32d2fd6238d8fbd0e672befa1aca8672d4bd1bedb1a7a4205017" },
  { version: 6, name: "protocol_interrupted_turns", checksum: "830347dbbb07727254d51c8df2a09e01ee73411cf46e8b4a3e8a6889c63df1da" },
  { version: 7, name: "protocol_chat_stopped", checksum: "a0e9e70e2e6b1ff6dcb883c0d1ea5e5ad7e2a1119041e5415648dd26aafef12d" },
  { version: 8, name: "protocol_turn_usage", checksum: "77e1af8217a3c2f4b3b087fadd58dbf3f5fe534fc3b50e3ff5347344abc7d312" },
  { version: 9, name: "protocol_chat_handoffs", checksum: "c8b96d54447899be62ba640eacedd56aa6a3dcc98f2584dac25e038b9f30e196" },
  { version: 10, name: "protocol_chat_context", checksum: "e8654ea8eaa3f5e6adbf79d34ba6f5bd9e78773118fd1d78189a965b54d560a5" },
  { version: 11, name: "protocol_chat_stop_reason", checksum: "c81e4bb5a75969ec6734dd77fb509d12c713ff315db7f988b5d3c059534adeea" },
  { version: 12, name: "protocol_tool_approvals", checksum: "24bc8b754963b158509f1e84404bf35d87da178a5a70fa74ccc9c9258f9ea331" },
  { version: 13, name: "protocol_tool_approval_cancellation", checksum: "f716086182dabcd6b8a6ac3e6f96436aa60a06cdf52068bd09aa2dea41bd1096" },
  { version: 14, name: "browser_session_issuance", checksum: "9016bd3ca1d479cad6850b3692a1ed965f1ad6c81f38c68c88f3c6595cf24f0f" },
  { version: 15, name: "protocol_chat_segments", checksum: "649150027c847d7992d1a68d7c2324d7a1f3b6798b7925ba8d0f3af22d2d0c6c" },
  { version: 16, name: "project_leads", checksum: "6ca9b139b21ab36a57d1b584ea541bfca284b905c34f1bca2a487bf57e678b69" },
  { version: 17, name: "protocol_chat_context_window", checksum: "ef8fa5de6607f97965596adb6695bbc37619f0071396c173d0d53b9f4d257247" },
  { version: 18, name: "protocol_chat_measured_model", checksum: "0da28ac3986486ccab3320b1b119db1b722fee89df15f945a53fba017da18cc6" },
  { version: 19, name: "claude_model_window", checksum: "50d2ae0a6976f8bd9273dba5569cd4e54f3e2147e7ef503b2a6b32b390132d5d" },
  { version: 20, name: "claude_account_model_window", checksum: "15a346befa20880965e5d2a93d3e5042e0865e0c36af287133db7854494f1e0e" },
  { version: 21, name: "project_lead_revision", checksum: "a27df8742d9113ab7a70b8861586b6e227a3b376eaa1a49ecae9bba5ebc5df8a" },
  { version: 22, name: "protocol_chat_role_told", checksum: "38832df15483f980682593d5f5b4fa72bfa8e087073deaac8b15b9baa3b02a2b" },
  { version: 23, name: "agent_identities", checksum: "3a4da90037fe07c28d3c864b2b739c0c894422bdd2a00bd3b1c82daf4241d968" },
  { version: 24, name: "agent_links", checksum: "c3c694ed98e80d6a78b42ea9eac964570c2c25975f35171d7dcc29fa98c4b1bf" },
  { version: 25, name: "protocol_chat_role_told_lane", checksum: "dead65fbb73005ddcc90f6cc68f830f93383b12aff679297aea8a118976fe479" },
  { version: 26, name: "agent_links_unsent_typing", checksum: "531ed4982fab5f22b8f4a26c740c68a9ca608d7bcb0d6942d1a5ad5d4c0bb657" },
  { version: 27, name: "agent_links_heard", checksum: "bf164c85a27b32aa482cc157cdadc0b0ce44b488ffc1ca7d621e7c0c3194964a" },
  { version: 28, name: "protocol_chat_model_windows", checksum: "4dae309264cfaeb3c4cae612d28e2830520f169bd922a9775a4a0d45245c77f0" },
  { version: 29, name: "protocol_chat_queue", checksum: "f84a259718adcf8174ae6764bcf9321c96964f341aad05fe3c4f0c9e67e388c5" },
  { version: 30, name: "protocol_chat_restart_cut", checksum: "221eb493b855d872a7c264f5a48f281764328420f43c05a16cf9c3666854d944" },
];
const ledgerSql = "SELECT version, name, checksum FROM schema_migrations ORDER BY version";
const schemaSql = "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name";
const legacyAgentId = "legacy-agent";

let dir: string;
let store: StateStore | undefined;

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "lanehouse-store-")); });
afterEach(async () => {
  store?.close();
  store = undefined;
  await rm(dir, { recursive: true, force: true });
});

function createHistoricalDatabase(path: string, version: number) {
  writeFileSync(path, "", { mode: 0o600, flag: "wx" });
  using legacy = new Database(path);
  legacy.exec("PRAGMA foreign_keys=ON; PRAGMA auto_vacuum=INCREMENTAL");
  legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL) STRICT");
  for (const [index, { name, sql }] of migrations.slice(0, version).entries()) {
    legacy.exec(sql);
    const checksum = createHash("sha256").update(sql).digest("hex");
    legacy.run("INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)", [index + 1, name, checksum]);
  }
  expect(legacy.query(ledgerSql).all()).toEqual(migrationHistory.slice(0, version));
  legacy.exec("INSERT INTO auth_audit (at, surface, outcome, reason) VALUES (1, 'http', 'deny', 'LAUNCH_CODE')");
  if (version >= 2) {
    legacy.exec("INSERT INTO auth_denial_counts (reason, count) VALUES ('LAUNCH_CODE', 7)");
  }
  if (version >= 5) {
    legacy.exec(`
      INSERT INTO projects (id, root, body) VALUES ('legacy-project', '/legacy', '{}');
      INSERT INTO worktrees (id, project_id, root, body) VALUES ('legacy-worktree', 'legacy-project', '/legacy', '{}');
      INSERT INTO sessions (id, project_id, worktree_id, updated_at, body)
        VALUES ('legacy-session', 'legacy-project', 'legacy-worktree', '2026-12-02', '{}');
      INSERT INTO agents (id, session_id, worktree_id, body)
        VALUES ('legacy-agent', 'legacy-session', 'legacy-worktree', '{}');
      INSERT INTO protocol_chats (agent_id, native_id, delivered, turn_id, command_id, outcome)
        VALUES ('legacy-agent', 'native-chat', 1, 'saved-turn', 'saved-command', 'cancelled');
    `);
  }
  if (version >= 6) {
    legacy.exec(`INSERT INTO protocol_interrupted_turns (agent_id, command_id, turn_id)
      VALUES ('legacy-agent', 'saved-command', 'saved-turn')`);
  }
  if (version === 10) legacy.exec("UPDATE protocol_chats SET stopped = 1");
  if (version >= 12) {
    legacy.exec(`INSERT INTO protocol_tool_approvals VALUES
      ('legacy-agent', 'native-chat', 'old-allowed', 'allowed'),
      ('legacy-agent', 'native-chat', 'old-denied', 'denied'),
      ('legacy-agent', 'native-chat', 'old-pending', 'pending')`);
  }
}

test("a second connection in one process cannot hold the owner lock", () => {
  const release = acquireOwnerLock(dir);
  try {
    expect(() => acquireOwnerLock(dir)).toThrow("already running");
  } finally {
    release();
  }
  acquireOwnerLock(dir)();
});

test("rollbacks consume no sequence and retained cursors survive reopening", () => {
  store = new StateStore(dir, { feedCount: 2 });
  const start = store.snapshot().cursor;
  expect(() => store!.write(() => { store!.put(initialRows[0]!); throw new Error("rolled back"); }))
    .toThrow("rolled back");
  expect(store.snapshot()).toEqual({ cursor: start, rows: [] });
  store.write(() => initialRows.forEach((row) => store!.put(row)));
  expect(store.changes(0, 10).map(({ seq }) => seq)).toEqual([1]);
  for (const title of ["Next", "Latest"]) {
    const session = store.get("session", sessionId)!;
    store.write(() => store!.put({ entity: "session", value: { ...session, title } }));
  }
  store.close();
  store = new StateStore(dir, { feedCount: 2 });
  expect(store.snapshot().cursor).toEqual({ streamId: start.streamId, afterSeq: 3 });
  expect(store.head().prunedThrough).toBe(1);
  expect(store.changes(1, 10).map(({ seq }) => seq)).toEqual([2, 3]);
  expect(store.get("session", sessionId)?.title).toBe("Latest");
});

test("SQLite rejects content-bearing metadata and creates owner-only files", () => {
  const release = acquireOwnerLock(dir);
  try {
    store = new StateStore(dir);
    const privateText = "syntheticConversationShouldNotBePersisted";
    const unsafeRow = { ...initialRows[2]!, value: { ...initialRows[2]!.value, privateText } } as unknown as Entity;
    expect(() => store!.write(() => store!.put(unsafeRow))).toThrow("Invalid entity");
    store.write(() => initialRows.forEach((row) => store!.put(row)));
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    const names = readdirSync(dir);
    expect(names).toEqual(expect.arrayContaining(["lanehouse.sqlite", "lanehouse.sqlite-wal",
      "lanehouse.sqlite-shm", "server-owner.sqlite"]));
    for (const name of names) {
      const file = join(dir, name);
      expect(lstatSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(file).includes(privateText)).toBe(false);
    }
    const inspect = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
    try {
      expect(inspect.query("SELECT count(*) AS count FROM schema_migrations").get()).toEqual({ count: migrationHistory.length });
    } finally {
      inspect.close();
    }
  } finally {
    release();
  }
});

test("putting a lane row says a lane is derived, never stored", () => {
  const release = acquireOwnerLock(dir);
  try {
    store = new StateStore(dir);
    const lane = { entity: "lane", value: { id: crypto.randomUUID() } } as unknown as Entity;
    expect(() => store!.write(() => store!.put(lane))).toThrow("A lane is derived, never stored");
  } finally {
    release();
  }
});

test("a chat's private return mode survives session updates and stays out of the feed", () => {
  const opened = store = new StateStore(dir);
  opened.write(() => initialRows.forEach((row) => opened.put(row)));
  const session = opened.get("session", sessionId)!;
  opened.write(() => opened.put({ entity: "session", value: { ...session, chatSettings: { mode: "plan" } } }, { mode: "auto" }));
  const planned = opened.get("session", sessionId)!;
  opened.write(() => opened.put({ entity: "session", value: { ...planned, title: "Planning" } }));
  expect(opened.planReturn(sessionId)).toEqual({ mode: "auto" });
  expect(JSON.stringify([planned, opened.snapshot(), opened.changes(0, 20)])).not.toContain("planReturn");
  opened.write(() => opened.put({ entity: "session", value: { ...planned, chatSettings: { mode: "auto" } } }));
  expect(opened.planReturn(sessionId)).toBeUndefined();
});

test("opening a version-one database adds counters while preserving existing audit rows", () => {
  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, 1);
  store = new StateStore(dir);
  store.audit("http", "deny", "HOST");
  store.maintain();
  using inspect = new Database(path, { readonly: true });
  expect(inspect.query("SELECT reason FROM auth_audit ORDER BY seq").all())
    .toEqual([{ reason: "LAUNCH_CODE" }, { reason: "HOST" }]);
  expect(inspect.query("SELECT reason, count FROM auth_denial_counts").all())
    .toEqual([{ reason: "HOST", count: 1 }]);
});

test("fresh StateStore startup applies every migration", () => {
  new StateStore(dir).close();
  using inspect = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  expect(inspect.query(ledgerSql).all()).toEqual(migrationHistory);
  expect(inspect.query("SELECT 1 FROM protocol_interrupted_turns").all()).toEqual([]);
});

test("ordinary updates run the updater's opened hook before migrating", () => {
  const path = join(dir, "lanehouse.sqlite");
  const previous = migrationHistory.slice(0, -1);
  createHistoricalDatabase(path, previous.length);
  const ledger = () => {
    using inspect = new Database(path, { readonly: true });
    return inspect.query(ledgerSql).all();
  };
  let ledgerAtOpen: unknown;
  new StateStore(dir, {}, () => { ledgerAtOpen = ledger(); }).close();
  expect(ledgerAtOpen).toEqual(previous);
  expect(ledger()).toEqual(migrationHistory);
  expect(readdirSync(dir).some((name) => name.startsWith("desktop-backup-"))).toBe(false);
});

test("desktop migration check refuses an old database without changing its ledger", () => {
  const path = join(dir, "lanehouse.sqlite");
  const previous = migrationHistory.slice(0, -1);
  createHistoricalDatabase(path, previous.length);
  expect(() => new StateStore(dir, {}, undefined, "check").close()).toThrow(DesktopMigrationRequired);
  using inspect = new Database(path, { readonly: true });
  expect(inspect.query(ledgerSql).all()).toEqual(previous);
  expect(readdirSync(dir)).toEqual(["lanehouse.sqlite"]);
});

test("desktop migration approval syncs a complete private backup before migrating", () => {
  const path = join(dir, "lanehouse.sqlite");
  const previous = migrationHistory.slice(0, -1);
  createHistoricalDatabase(path, previous.length);
  const sync = fs.fsyncSync;
  const syncedModes: number[] = [];
  const syncing = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    using inspect = new Database(path, { readonly: true });
    expect(inspect.query(ledgerSql).all()).toEqual(previous);
    syncedModes.push(fs.fstatSync(fd).mode & 0o777);
    sync(fd);
  });
  try {
    new StateStore(dir, {}, undefined, "approved").close();
  } finally {
    syncing.mockRestore();
  }
  expect(syncedModes).toEqual([0o600, 0o700, 0o700]);
  const backups = readdirSync(dir).filter((name) => name.startsWith("desktop-backup-"));
  expect(backups).toHaveLength(1);
  const folder = join(dir, backups[0]!);
  const backup = join(folder, "lanehouse.sqlite");
  expect(lstatSync(folder).mode & 0o777).toBe(0o700);
  expect(lstatSync(backup).mode & 0o777).toBe(0o600);
  using saved = new Database(backup, { readonly: true });
  using live = new Database(path, { readonly: true });
  expect(saved.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(saved.query(ledgerSql).all()).toEqual(previous);
  expect(live.query(ledgerSql).all()).toEqual(migrationHistory);
  for (const table of ["projects", "sessions", "protocol_chats"]) {
    const rows = saved.query(`SELECT * FROM ${table}`).all();
    expect(rows).toHaveLength(1);
    expect(live.query(`SELECT * FROM ${table}`).all()[0]).toMatchObject(rows[0] as object);
  }
});

test("desktop migration removes an unsynced backup and leaves the old schema", () => {
  const path = join(dir, "lanehouse.sqlite");
  const previous = migrationHistory.slice(0, -1);
  createHistoricalDatabase(path, previous.length);
  const syncing = spyOn(fs, "fsyncSync").mockImplementationOnce(() => { throw new Error("Scratch sync failed"); });
  try {
    expect(() => new StateStore(dir, {}, undefined, "approved").close()).toThrow("Scratch sync failed");
  } finally {
    syncing.mockRestore();
  }
  expect(readdirSync(dir)).toEqual(["lanehouse.sqlite"]);
  using inspect = new Database(path, { readonly: true });
  expect(inspect.query(ledgerSql).all()).toEqual(previous);
});

test("the restart migration leaves old completed and cancelled chats unmarked", () => {
  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, 29);
  {
    using legacy = new Database(path);
    legacy.run("UPDATE protocol_chats SET outcome = 'cancelled' WHERE agent_id = ?", [legacyAgentId]);
  }
  store = new StateStore(dir);
  expect(store.conversations.get(legacyAgentId)?.outcome).toBe("cancelled");
  expect(store.conversations.restartCuts()).toEqual([]);
});

test("the pre-leads schema preserves ordinary sessions and adds an empty lead binding table", () => {
  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, 15);
  store = new StateStore(dir);
  using inspect = new Database(path, { readonly: true });
  expect(inspect.query("SELECT id, project_id FROM sessions").all())
    .toEqual([{ id: "legacy-session", project_id: "legacy-project" }]);
  expect(inspect.query("SELECT project_id FROM project_leads").all()).toEqual([]);
});

test("migration 26 adds an empty unsent-typing mark to every existing lane", () => {
  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, 25);
  {
    using legacy = new Database(path);
    legacy.run(`INSERT INTO agent_links (agent_id, parent_agent_id, project_id, provider, role, started_at)
      VALUES ('legacy-agent', NULL, 'legacy-project', 'terminal', 'build', '2026-12-02')`);
  }
  store = new StateStore(dir);
  using inspect = new Database(path, { readonly: true });
  expect(inspect.query(ledgerSql).all()).toEqual(migrationHistory);
  expect(inspect.query("SELECT agent_id, unsent_typing FROM agent_links").all())
    .toEqual([{ agent_id: "legacy-agent", unsent_typing: null }]);
  expect(() => inspect.query("SELECT 1").get()).not.toThrow();
});

// What a lane's hearing chat heard is saved from now on. Every report saved before counts as heard, so an upgrade
// sends no old report; a lane with no report yet has nothing heard.
test("migration 27 counts every saved lane report as heard", () => {
  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, 26);
  {
    using legacy = new Database(path);
    legacy.exec(`
      INSERT INTO agents (id, session_id, worktree_id, body) VALUES ('legacy-lane', 'legacy-session', 'legacy-worktree', '{}');
      INSERT INTO agent_links (agent_id, parent_agent_id, project_id, provider, role, started_at, report_turn_id, report, report_line)
        VALUES ('legacy-agent', NULL, 'legacy-project', 'claude', 'build', '2026-12-02', 'turn-1', 'DONE', 'STATUS: DONE old');
      INSERT INTO agent_links (agent_id, parent_agent_id, project_id, provider, role, started_at)
        VALUES ('legacy-lane', NULL, 'legacy-project', 'claude', 'build', '2026-12-03');
    `);
  }
  store = new StateStore(dir);
  using inspect = new Database(path, { readonly: true });
  expect(inspect.query(ledgerSql).all()).toEqual(migrationHistory);
  expect(inspect.query("SELECT agent_id, report_turn_id, heard_turn_id FROM agent_links ORDER BY agent_id").all()).toEqual([
    { agent_id: "legacy-agent", report_turn_id: "turn-1", heard_turn_id: "turn-1" },
    { agent_id: "legacy-lane", report_turn_id: null, heard_turn_id: null },
  ]);
  expect(store.lanes.unheard()).toEqual([]);
});

test("a previously stored Claude lead keeps its binding and uses the current chat title", () => {
  const opened = store = new StateStore(dir);
  const agentId = crypto.randomUUID();
  opened.write(() => {
    initialRows.forEach((row) => opened.put(row));
    opened.put({ entity: "agent", value: {
      id: agentId, sessionId, worktreeId, role: "assistant", profile: "conversation", mode: "protocol",
      capabilities: ["timeline"], status: { value: "ready", source: "lifecycle", observedAt: date },
    } });
    opened.conversations.create(agentId);
  });
  opened.close();
  {
    using previous = new Database(join(dir, "lanehouse.sqlite"));
    previous.run("INSERT INTO project_leads (project_id, agent_id) VALUES (?, ?)", [projectId, agentId]);
  }
  const reopened = store = new StateStore(dir);
  const project = { id: projectId, root: "/project" };
  const lead = { name: "Shell", sessionId };
  expect(reopened.snapshot().rows).toContainEqual({ entity: "project", value: { ...project, lead } });
  const session = reopened.get("session", sessionId)!;
  reopened.write(() => reopened.put({ entity: "session", value: { ...session, title: "Updated chat title" } }));
  expect(reopened.snapshot().rows).toContainEqual({
    entity: "project", value: { ...project, lead: { ...lead, name: "Updated chat title" } },
  });
  reopened.write(() => reopened.put({ entity: "session", value: { ...session, closedAt: date } }));
  expect(reopened.projectLeadSession(projectId)).toBeUndefined();
});

test("a project with a null lead agent stays unassigned in the roster", () => {
  const opened = store = new StateStore(dir);
  opened.write(() => initialRows.forEach((row) => opened.put(row)));
  opened.close();
  {
    using previous = new Database(join(dir, "lanehouse.sqlite"));
    previous.run("INSERT INTO project_leads (project_id, agent_id) VALUES (?, NULL)", [projectId]);
  }
  const reopened = store = new StateStore(dir);
  const project = { id: projectId, root: "/project" };
  expect(reopened.snapshot().rows).toContainEqual({ entity: "project", value: project });
  expect(reopened.snapshot().rows).toContainEqual(initialRows[2]!);
});

test("an open lead session stays classified as a lead once its ended agent ages out", () => {
  const opened = store = new StateStore(dir);
  const agentId = crypto.randomUUID();
  const holderEpoch = crypto.randomUUID();
  const later = "2026-12-03T01:02:03.000Z";
  opened.write(() => {
    initialRows.forEach((row) => opened.put(row));
    opened.put({ entity: "agent", value: {
      id: agentId, sessionId, worktreeId, role: "assistant", profile: "conversation", mode: "protocol",
      capabilities: ["timeline"], status: { value: "exited", source: "lifecycle", observedAt: date },
    } });
    opened.conversations.create(agentId);
    opened.setProjectLead(projectId, agentId);
    for (let spawnOrdinal = 1; spawnOrdinal <= 8; spawnOrdinal++) {
      opened.put({ entity: "terminal", value: {
        id: crypto.randomUUID(), holderEpoch, sessionId, worktreeId, spawnOrdinal, name: "Shell",
        createdAt: date, grid: { cols: 80, rows: 24 }, lifecycle: "exited", exit: { observedAt: later, code: 0 },
      } });
    }
  });
  const { rows } = opened.snapshot();
  expect(rows.some((row) => row.entity === "agent" && row.value.id === agentId)).toBe(false);
  expect(rows).toContainEqual({
    entity: "project", value: { id: projectId, root: "/project", lead: { name: "Shell", sessionId } },
  });
});

test("maintenance uses the supplied session time only for browser expiry", () => {
  const opened = store = new StateStore(dir);
  const wall = Date.parse(date);
  const expiry = wall + 86_400_000;
  opened.createBrowserSession("fixture-digest", "fixture-proof-digest", {
    id: sessionId, issuedAt: wall, expiresAt: expiry,
  });
  opened.maintain(wall, expiry - 1);
  expect(opened.browserSession("fixture-digest", wall)?.expiresAt).toBe(expiry);
  opened.maintain(wall, expiry);
  expect(opened.browserSession("fixture-digest", wall)).toBeNull();
  expect(opened.head().receiptTimeFloor).toBe(wall);
});

test("finishing the same turn again safely updates its saved usage", () => {
  const opened = store = new StateStore(dir);
  const agentId = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  opened.write(() => {
    for (const row of initialRows) opened.put(row);
    opened.put({ entity: "agent", value: {
      id: agentId, sessionId, worktreeId, role: "assistant", profile: "conversation", mode: "protocol",
      capabilities: ["timeline", "native_resume"],
      status: { value: "ready", source: "lifecycle", observedAt: date },
    } });
    opened.conversations.create(agentId);
    opened.conversations.start(agentId, turnId, crypto.randomUUID());
  });
  const finish = (output: number) => opened.write(() => {
    opened.conversations.finish(agentId, turnId, "completed");
    opened.conversations.saveUsage(agentId, turnId, { input: 20, output });
  });
  finish(8);
  finish(11);
  expect(opened.conversations.get(agentId)?.outcome).toBe("completed");
  expect(opened.conversations.usage(agentId, turnId)).toMatchObject({ input: 20, output: 11 });
});

test.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])("version %i upgrades to the fresh schema and reopens without rerunning migrations", (version) => {
  const freshDir = join(dir, "fresh");
  mkdirSync(freshDir, { mode: 0o700 });
  new StateStore(freshDir).close();
  using fresh = new Database(join(freshDir, "lanehouse.sqlite"), { readonly: true });
  const freshSchema = fresh.query(schemaSql).all();

  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, version);
  if (version >= 3) {
    using legacy = new Database(path);
    legacy.run("INSERT INTO browser_sessions (id, digest, expires_at) VALUES (?, ?, ?)",
      ["historical-browser", "digest-fixture", Date.parse(date) + 30 * 86_400_000]);
    if (version >= 4) legacy.run("UPDATE browser_sessions SET proof_digest = ?", ["proof-digest-fixture"]);
    if (version >= 14) legacy.run("UPDATE browser_sessions SET issued_at = ?", [Date.parse(date)]);
  }
  for (let opens = 0; opens < 2; opens++) {
    store = new StateStore(dir);
    using inspect = new Database(path, { readonly: true });
    expect(inspect.query(schemaSql).all()).toEqual(freshSchema);
    expect(inspect.query("SELECT reason FROM auth_audit").all()).toEqual([{ reason: "LAUNCH_CODE" }]);
    expect(inspect.query("SELECT reason, count FROM auth_denial_counts").all())
      .toEqual(version >= 2 ? [{ reason: "LAUNCH_CODE", count: 7 }] : []);
    expect(inspect.query("SELECT issued_at AS issuedAt FROM browser_sessions").all())
      .toEqual(version >= 3 ? [{ issuedAt: Date.parse(date) }] : []);
    expect(store.browserSession("digest-fixture", Date.parse(date))?.issuedAt ?? null)
      .toBe(version >= 4 ? Date.parse(date) : null);
    expect(inspect.query(ledgerSql).all()).toEqual(migrationHistory);
    if (version >= 5) {
      expect(store.conversations.get(legacyAgentId)).toEqual({
        agentId: legacyAgentId, nativeId: "native-chat", delivered: 1, stopped: version === 10 ? 1 : 0, stopReason: null,
        turnId: "saved-turn", commandId: "saved-command", outcome: "cancelled",
        ordinal: 0, boundaryAt: null, freshIntentId: null, freshStart: 0,
      });
      expect(store.conversations.interrupted(legacyAgentId, ["saved-command"]))
        .toEqual(new Map([["saved-command", "saved-turn"]]));
      expect(store.conversations.context(legacyAgentId)).toBeUndefined();
    }
    if (version >= 12) {
      using writable = new Database(path);
      const conversations = new ConversationState(writable);
      const binding = store.conversations.get(legacyAgentId)!;
      expect(store.conversations.approvals(binding, ["old-allowed", "old-denied", "old-pending"]))
        .toEqual(new Map([["old-allowed", "allowed"], ["old-denied", "denied"], ["old-pending", "pending"]]));
      expect(conversations.registerApproval(binding, "new-cancelled")).toBe(opens === 0);
      expect(conversations.settleApproval(binding, "new-cancelled", "cancelled")).toBe(opens === 0);
      expect(store.conversations.approvals(binding, ["new-cancelled"])).toEqual(new Map([["new-cancelled", "cancelled"]]));
    }
    // A read-only connection rejects any attempted migration write.
    migrate(inspect);
    store.close();
    store = undefined;
  }
});

test("renewal rechecks a stale session for the write step, expiration and revocation", () => {
  store = new StateStore(dir);
  const day = 86_400_000;
  const issuedAt = Date.parse(date);
  const session = { id: "active", issuedAt, expiresAt: issuedAt + 30 * day };
  store.createBrowserSession("digest", "proof-digest", session);
  expect(store.renewBrowserSession(session, issuedAt + day)?.expiresAt).toBe(issuedAt + 31 * day);
  expect(store.renewBrowserSession(session, issuedAt + day + 1)?.expiresAt).toBe(issuedAt + 31 * day);
  expect(store.renewBrowserSession(session, issuedAt + 31 * day)).toBeNull();
  store.revokeBrowserSession(session.id, false);
  expect(store.renewBrowserSession(session, issuedAt + 2 * day)).toBeNull();
  using inspect = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  expect(inspect.query("SELECT reason FROM auth_audit WHERE reason = 'BROWSER_SESSION_RENEWED'").all()).toHaveLength(1);
});

test("successful renewals have an audit limit separate from launch history", () => {
  const state = new StateStore(dir);
  store = state;
  const day = 86_400_000;
  const issuedAt = Date.parse(date);
  const path = join(dir, "lanehouse.sqlite");
  // Start with both partitions at capacity. The real create and renew must each evict one row.
  // Put launch rows first so the renewal cutoff covers rows from both partitions.
  {
    using seed = new Database(path);
    seed.exec(`
      WITH RECURSIVE history(at) AS (
        VALUES (1) UNION ALL SELECT at + 1 FROM history WHERE at < 512
      ), partitions(reason) AS (
        VALUES ('LAUNCH_REDEEMED'), ('BROWSER_SESSION_RENEWED')
      )
      INSERT INTO auth_audit (at, surface, outcome, reason, principal)
      SELECT at, 'http', 'allow', reason, 'local' FROM history CROSS JOIN partitions ORDER BY reason DESC, at
    `);
  }
  const session = { id: "active", issuedAt, expiresAt: issuedAt + 30 * day };
  state.createBrowserSession("digest", "proof-digest", session);
  expect(state.renewBrowserSession(session, issuedAt + day)?.expiresAt).toBe(issuedAt + 31 * day);
  using inspect = new Database(path, { readonly: true });
  expect(inspect.query(`
    SELECT reason, count(*) AS count, min(at) AS oldest, sum(at > 512) AS new_rows
    FROM auth_audit WHERE outcome = 'allow' GROUP BY reason ORDER BY reason
  `).all()).toEqual([
    { reason: "BROWSER_SESSION_RENEWED", count: 512, oldest: 2, new_rows: 1 },
    { reason: "LAUNCH_REDEEMED", count: 512, oldest: 2, new_rows: 1 },
  ]);
});

test("upgrading a cookie-only browser session requires a new sign-in", () => {
  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, 3);
  {
    using legacy = new Database(path);
    legacy.exec(`
      INSERT INTO browser_sessions (id, digest, expires_at) VALUES ('old-session', 'old-digest', 200);
      UPDATE app_meta SET app_port = 47258;
    `);
  }
  const upgraded = new StateStore(dir);
  try {
    expect(upgraded.appPort()).toBe(47258);
    expect(upgraded.browserSession("old-digest", 100)).toBeNull();
  } finally { upgraded.close(); }
});

test("SQLite startup refuses symlinks and divergent migration checksums", () => {
  const path = join(dir, "lanehouse.sqlite");
  symlinkSync("unrelated", path);
  expect(() => new StateStore(dir)).toThrow("private regular file");
  unlinkSync(path);
  new StateStore(dir).close();
  const edit = new Database(path);
  edit.run("UPDATE schema_migrations SET checksum = 'different'");
  edit.close();
  expect(() => new StateStore(dir)).toThrow(/migration history.*upgrade/i);
});

test("SQLite startup describes how to recover from corruption and preserves the file", () => {
  const path = join(dir, "lanehouse.sqlite");
  writeFileSync(path, "invalid database bytes", { mode: 0o600 });
  expect(() => new StateStore(dir)).toThrow(/corrupt.*move.*aside/i);
  expect(readFileSync(path, "utf8")).toBe("invalid database bytes");
});

test("a legacy stopped binding survives migration and remains current until atomic fresh activation", () => {
  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, 7);
  using legacy = new Database(path);
  legacy.run("UPDATE protocol_chats SET stopped = 1 WHERE agent_id = ?", [legacyAgentId]);
  store = new StateStore(dir);
  using db = new Database(path);
  const state = new ConversationState(db);
  const old = state.get(legacyAgentId)!;
  expect(old).toMatchObject({ stopped: 1, stopReason: null, ordinal: 0, nativeId: "native-chat" });
  db.transaction(() => {
    state.armFresh(legacyAgentId, "intent");
    state.reserveFresh(legacyAgentId, "turn", "command");
  })();
  expect(state.get(legacyAgentId)?.nativeId).toBe(old.nativeId);
  expect(state.pendingFresh()).toEqual([{ agentId: legacyAgentId, turnId: "turn", commandId: "command" }]);
  const rotate = () => state.rotateFresh(old, "intent", "new-native", "turn", "command", date, true);
  expect(() => db.transaction(() => { rotate(); throw Error("rollback"); })()).toThrow("rollback");
  expect(state.segment(legacyAgentId, 0)).toBeUndefined();
  db.transaction(rotate)();
  expect(state.get(legacyAgentId)).toMatchObject({ nativeId: "new-native", delivered: 0, stopped: 0,
    ordinal: 1, boundaryAt: date, freshIntentId: null, outcome: "running" });
  expect(state.segment(legacyAgentId, 0)).toMatchObject({ nativeId: "native-chat", delivered: 1, outcome: "cancelled" });
  expect(state.pendingFresh()).toEqual([]);
});

test("rotateFresh refuses a handoff and a native ID claimed by an archived segment", () => {
  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, migrations.length);
  using db = new Database(path);
  db.exec(`PRAGMA foreign_keys=ON;
    INSERT INTO terminals (id, holder_epoch, session_id, agent_id, worktree_id, spawn_ordinal, body)
      VALUES ('terminal', 'epoch', 'legacy-session', 'legacy-agent', 'legacy-worktree', 1, '{}');
    INSERT INTO protocol_chat_segments (agent_id, ordinal, native_id, delivered)
      VALUES ('legacy-agent', 0, 'claimed-native', 1);
    UPDATE protocol_chats SET ordinal = 1 WHERE agent_id = 'legacy-agent';`);
  const state = new ConversationState(db);
  state.armFresh(legacyAgentId, "intent");
  state.reserveFresh(legacyAgentId, "turn", "command");
  const old = state.get(legacyAgentId)!;
  const rotate = db.transaction((nativeId: string) => state.rotateFresh(old, "intent", nativeId, "turn", "command", date, true));

  db.run("INSERT INTO protocol_chat_handoffs VALUES (?, ?, 'opening')", [legacyAgentId, "terminal"]);
  expect(rotate("unclaimed-native")).toBeUndefined();
  state.endHandoff("terminal");
  expect(rotate("claimed-native")).toBeUndefined();
  expect(state.get(legacyAgentId)).toEqual(old);
  expect(state.pendingFresh()).toEqual([{ agentId: legacyAgentId, turnId: "turn", commandId: "command" }]);
});

test("a fresh start clears the context meter but keeps the measured model window", () => {
  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, migrations.length);
  using db = new Database(path);
  db.exec("PRAGMA foreign_keys=ON;");
  const state = new ConversationState(db);
  state.saveContext(legacyAgentId, { used: 57_856, limit: 800_000, window: 1_000_000, compactAt: 767_000 });
  state.saveContextWindow(legacyAgentId, "default", 1_000_000);
  expect(state.contextWindow(legacyAgentId, "default")).toEqual({ window: 1_000_000, model: "default" });
  state.saveContextWindow(legacyAgentId, "default", 1_000_000, "claude-opus-5-5");
  expect(state.context(legacyAgentId)).toEqual({ used: 57_856, limit: 800_000, window: 1_000_000, compactAt: 767_000 });
  state.saveContext(legacyAgentId, { used: 1, limit: 10 });
  expect(state.context(legacyAgentId)).toEqual({ used: 1, limit: 10 });
  state.armFresh(legacyAgentId, "intent");
  state.reserveFresh(legacyAgentId, "turn", "command");
  const old = state.get(legacyAgentId)!;
  db.transaction(() => state.rotateFresh(old, "intent", "fresh-native", "turn", "command", date, true))();
  expect(state.context(legacyAgentId)).toBeUndefined();
  expect(state.contextWindow(legacyAgentId, "default")).toEqual({ window: 1_000_000, model: "default", measured: "claude-opus-5-5" });
});

// A chat keeps one window per model choice. The upgrade moves each chat's one saved row over
// as it is (forward only), and a switch no longer overwrites another choice's window.
test("the upgrade keeps each chat's saved window, and windows are kept per model choice from then on", () => {
  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, 27);
  using db = new Database(path);
  db.exec(`PRAGMA foreign_keys=ON;
    INSERT INTO protocol_chat_model_window (agent_id, model, window, measured_model) VALUES ('legacy-agent', 'sonnet', 200000, 'claude-sonnet-5-5');
    INSERT INTO protocol_chat_context (agent_id, used, "limit", window, compact_at) VALUES ('legacy-agent', 10, 160000, 200000, 127000);`);
  migrate(db);
  const state = new ConversationState(db);
  expect(state.contextWindow(legacyAgentId, "sonnet")).toEqual({ window: 200_000, model: "sonnet", measured: "claude-sonnet-5-5" });
  expect(state.context(legacyAgentId)).toEqual({ used: 10, limit: 160_000, window: 200_000, compactAt: 127_000 });
  state.saveContextWindow(legacyAgentId, "default", 1_000_000, "claude-fable-5-2");
  expect(state.contextWindow(legacyAgentId, "sonnet")).toEqual({ window: 200_000, model: "sonnet", measured: "claude-sonnet-5-5" });
  expect(state.contextWindow(legacyAgentId, "default")).toEqual({ window: 1_000_000, model: "default", measured: "claude-fable-5-2" });
  state.saveContext(legacyAgentId, { used: 11, limit: 800_000, model: "default" });
  expect(state.context(legacyAgentId)).toEqual({ used: 11, limit: 800_000, model: "default" });
});

test("queue: the upgrade to schema 29 keeps every chat and starts with empty queues; a queue goes with its chat", () => {
  const path = join(dir, "lanehouse.sqlite");
  createHistoricalDatabase(path, 28);
  using db = new Database(path);
  db.exec("PRAGMA foreign_keys=ON");
  const before = new ConversationState(db).get(legacyAgentId);
  migrate(db);
  const state = new ConversationState(db);
  expect(state.get(legacyAgentId)).toEqual(before!);
  expect(state.queuedChats()).toEqual([]);
  const items = [
    { id: "one", text: "first\n\nline two", effort: "high" as const, approvals: true as const, turnId: "turn", unconfirmed: true as const },
    { id: "two", text: "first\n\nline two", effort: "default" as const },
  ];
  state.saveQueue(legacyAgentId, items);
  expect(state.queue(legacyAgentId)).toEqual(items);
  state.dropDelivered("turn");
  expect(state.queue(legacyAgentId)).toEqual([items[1]!]);
  db.run("DELETE FROM sessions WHERE id = 'legacy-session'");
  expect(state.queuedChats()).toEqual([]);
});

test("queue: a build that does not know a database's newest schema refuses it and changes nothing", () => {
  const path = join(dir, "lanehouse.sqlite");
  new StateStore(dir).close();
  const newer = new Database(path);
  newer.run("INSERT INTO schema_migrations (version, name, checksum) VALUES (?, 'from_a_newer_build', 'x')", [migrations.length + 1]);
  const ledger = newer.query(ledgerSql).all();
  newer.close();
  expect(() => new StateStore(dir)).toThrow("Database migration history diverges from this build. Upgrade to the build that wrote it or restore a compatible backup.");
  using after = new Database(path, { readonly: true });
  expect(after.query(ledgerSql).all()).toEqual(ledger);
});
