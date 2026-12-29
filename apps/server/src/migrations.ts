import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

export const migrations = [{
  name: "initial_metadata",
  sql: `
    CREATE TABLE app_meta (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), stream_id TEXT NOT NULL,
      head INTEGER NOT NULL DEFAULT 0, pruned_through INTEGER NOT NULL DEFAULT 0,
      feed_bytes INTEGER NOT NULL DEFAULT 0, receipt_time_floor INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    INSERT INTO app_meta (singleton, stream_id) VALUES (1, lower(hex(randomblob(4)) || '-' ||
      hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) ||
      '-8' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))));

    CREATE TABLE projects (id TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, body TEXT NOT NULL) STRICT;
    CREATE TABLE worktrees (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), root TEXT NOT NULL,
      body TEXT NOT NULL, UNIQUE (project_id, root)
    ) STRICT;
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      worktree_id TEXT NOT NULL REFERENCES worktrees(id), closed_at TEXT,
      updated_at TEXT NOT NULL, body TEXT NOT NULL
    ) STRICT;
    CREATE INDEX sessions_by_project ON sessions (project_id, updated_at);
    CREATE INDEX sessions_by_closed_at ON sessions (closed_at);
    CREATE TABLE agents (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      worktree_id TEXT NOT NULL REFERENCES worktrees(id), ended_at TEXT, body TEXT NOT NULL
    ) STRICT;
    CREATE INDEX agents_by_session ON agents (session_id, ended_at);
    CREATE TABLE terminals (
      id TEXT PRIMARY KEY, holder_epoch TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agents(id), worktree_id TEXT NOT NULL REFERENCES worktrees(id),
      spawn_ordinal INTEGER NOT NULL, ended_at TEXT, body TEXT NOT NULL,
      UNIQUE (holder_epoch, spawn_ordinal)
    ) STRICT;
    CREATE INDEX terminals_by_session ON terminals (session_id, ended_at);
    CREATE INDEX terminals_by_epoch ON terminals (holder_epoch, ended_at);
    CREATE INDEX terminals_by_agent ON terminals (agent_id);
    CREATE TABLE turns (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL, outcome TEXT, UNIQUE(agent_id, ordinal)
    ) STRICT;
    CREATE TABLE requests (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      turn_id TEXT REFERENCES turns(id) ON DELETE CASCADE, body TEXT NOT NULL
    ) STRICT;
    CREATE INDEX requests_by_agent ON requests (agent_id);
    CREATE TABLE holder_ordinals (epoch TEXT PRIMARY KEY, high_water INTEGER NOT NULL) STRICT;
    CREATE TABLE change_feed (
      seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, bytes INTEGER NOT NULL, body TEXT NOT NULL
    ) STRICT;
    CREATE INDEX change_feed_by_time ON change_feed (at, seq);
    CREATE TABLE command_receipts (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, expires_at INTEGER NOT NULL, status TEXT NOT NULL,
      terminal_id TEXT, intent TEXT, body TEXT NOT NULL
    ) STRICT;
    CREATE INDEX receipts_by_expiry ON command_receipts (expires_at) WHERE status != 'accepted';
    CREATE INDEX receipts_by_terminal ON command_receipts (terminal_id) WHERE status = 'accepted';
    CREATE TABLE auth_audit (
      seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, surface TEXT NOT NULL,
      outcome TEXT NOT NULL, reason TEXT NOT NULL, principal TEXT
    ) STRICT;
  `,
}, {
  name: "auth_denial_counts",
  sql: `
    CREATE TABLE auth_denial_counts (
      reason TEXT PRIMARY KEY, count INTEGER NOT NULL
    ) STRICT;
  `,
}, {
  name: "remember_browser",
  sql: `
    ALTER TABLE app_meta ADD COLUMN app_port INTEGER CHECK (app_port BETWEEN 1 AND 65535);
    CREATE TABLE browser_sessions (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
    ) STRICT;
    CREATE INDEX browser_sessions_by_expiry ON browser_sessions (expires_at);
  `,
}, {
  name: "browser_page_proof",
  sql: `
    ALTER TABLE browser_sessions ADD COLUMN proof_digest TEXT;
  `,
}, {
  name: "protocol_chats",
  sql: `
    CREATE TABLE protocol_chats (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      native_id TEXT NOT NULL UNIQUE,
      delivered INTEGER NOT NULL DEFAULT 0,
      turn_id TEXT,
      command_id TEXT,
      outcome TEXT CHECK (outcome IN ('running', 'completed', 'failed', 'cancelled'))
    ) STRICT;
  `,
}, {
  name: "protocol_interrupted_turns",
  sql: `
    CREATE TABLE protocol_interrupted_turns (
      agent_id TEXT NOT NULL REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      command_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      PRIMARY KEY (agent_id, command_id)
    ) STRICT;
    INSERT INTO protocol_interrupted_turns (agent_id, command_id, turn_id)
      SELECT agent_id, command_id, turn_id FROM protocol_chats
      WHERE outcome = 'cancelled' AND command_id IS NOT NULL AND turn_id IS NOT NULL;
  `,
}, {
  name: "protocol_chat_stopped",
  sql: `
    ALTER TABLE protocol_chats ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1));
  `,
}, {
  name: "protocol_turn_usage",
  sql: `
    CREATE TABLE protocol_turn_usage (
      agent_id TEXT NOT NULL REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      input INTEGER CHECK (input >= 0),
      output INTEGER CHECK (output >= 0),
      cache_read INTEGER CHECK (cache_read >= 0),
      cache_write INTEGER CHECK (cache_write >= 0),
      PRIMARY KEY (agent_id, turn_id)
    ) STRICT;
  `,
}, {
  name: "protocol_chat_handoffs",
  sql: `
    CREATE TABLE protocol_chat_handoffs (
      agent_id TEXT PRIMARY KEY REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      terminal_id TEXT NOT NULL UNIQUE REFERENCES terminals(id),
      stage TEXT NOT NULL CHECK (stage IN ('opening', 'starting', 'terminal', 'returning'))
    ) STRICT;
  `,
}, {
  name: "protocol_chat_context",
  sql: `
    CREATE TABLE protocol_chat_context (
      agent_id TEXT PRIMARY KEY REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      used INTEGER NOT NULL CHECK (used >= 0),
      "limit" INTEGER NOT NULL CHECK ("limit" > 0)
    ) STRICT;
  `,
}, {
  name: "protocol_chat_stop_reason",
  sql: `
    ALTER TABLE protocol_chats ADD COLUMN stop_reason TEXT CHECK (stop_reason IN ('conversation_reset', 'workspace_changed', 'session_changed'));
  `,
}, {
  name: "protocol_tool_approvals",
  sql: `
    CREATE TABLE protocol_tool_approvals (
      agent_id TEXT NOT NULL REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      native_id TEXT NOT NULL,
      tool_use_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'allowed', 'denied')),
      PRIMARY KEY (agent_id, native_id, tool_use_id)
    ) STRICT;
  `,
}, {
  name: "protocol_tool_approval_cancellation",
  sql: `
    ALTER TABLE protocol_tool_approvals RENAME TO previous_protocol_tool_approvals;
    CREATE TABLE protocol_tool_approvals (
      agent_id TEXT NOT NULL REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      native_id TEXT NOT NULL,
      tool_use_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'allowed', 'denied', 'cancelled')),
      PRIMARY KEY (agent_id, native_id, tool_use_id)
    ) STRICT;
    INSERT INTO protocol_tool_approvals (agent_id, native_id, tool_use_id, outcome)
      SELECT agent_id, native_id, tool_use_id, outcome FROM previous_protocol_tool_approvals;
    DROP TABLE previous_protocol_tool_approvals;
  `,
}, {
  name: "browser_session_issuance",
  sql: `
    ALTER TABLE browser_sessions ADD COLUMN issued_at INTEGER NOT NULL DEFAULT 0;
    -- Earlier sessions always expired exactly 30 days after issuance.
    UPDATE browser_sessions SET issued_at = expires_at - 2592000000;
  `,
}, {
  name: "protocol_chat_segments",
  sql: `
    ALTER TABLE protocol_chats ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0 CHECK (ordinal >= 0);
    ALTER TABLE protocol_chats ADD COLUMN boundary_at TEXT;
    ALTER TABLE protocol_chats ADD COLUMN fresh_start INTEGER NOT NULL DEFAULT 0 CHECK (fresh_start IN (0, 1));
    ALTER TABLE protocol_chats ADD COLUMN fresh_intent_id TEXT;
    CREATE TABLE protocol_chat_segments (
      agent_id TEXT NOT NULL REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      native_id TEXT NOT NULL UNIQUE,
      delivered INTEGER NOT NULL CHECK (delivered IN (0, 1)),
      turn_id TEXT,
      command_id TEXT,
      outcome TEXT,
      boundary_at TEXT,
      PRIMARY KEY (agent_id, ordinal)
    ) STRICT;
    CREATE TABLE protocol_fresh_reservations (
      agent_id TEXT PRIMARY KEY REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      command_id TEXT NOT NULL UNIQUE
    ) STRICT;
  `,
}, {
  name: "project_leads",
  sql: `
    CREATE TABLE project_leads (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL
    ) STRICT;
  `,
}, {
  name: "protocol_chat_context_window",
  sql: `
    ALTER TABLE protocol_chat_context ADD COLUMN window INTEGER CHECK (window > 0);
    ALTER TABLE protocol_chat_context ADD COLUMN compact_at INTEGER CHECK (compact_at > 0);
    CREATE TABLE protocol_chat_model_window (
      agent_id TEXT PRIMARY KEY REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      window INTEGER NOT NULL CHECK (window > 0)
    ) STRICT;
  `,
}, {
  name: "protocol_chat_measured_model",
  // The canonical name of the model the window was measured on: user modelSettings are keyed by it.
  sql: `ALTER TABLE protocol_chat_model_window ADD COLUMN measured_model TEXT;`,
}, {
  name: "claude_model_window",
  // Each model's own context window, by canonical name, as a result last reported it: one for the whole store,
  // so a new chat starts its CLI with the compaction window already known.
  sql: `
    CREATE TABLE claude_model_window (
      model TEXT PRIMARY KEY,
      window INTEGER NOT NULL CHECK (window > 0)
    ) STRICT;
  `,
}, {
  name: "claude_account_model_window",
  // Per signed-in account (an opaque hash) and by window key, which keeps [1m]: a 1M variant and the standard
  // one of a model, or two accounts, no longer overwrite each other. Old rows are dropped and measured again.
  sql: `
    DROP TABLE claude_model_window;
    CREATE TABLE claude_account_model_window (
      account TEXT NOT NULL,
      model TEXT NOT NULL,
      window INTEGER NOT NULL CHECK (window > 0),
      PRIMARY KEY (account, model)
    ) STRICT;
  `,
}, {
  name: "project_lead_revision",
  // Bumped by every make, replace and stop. A stop keeps the row with no agent, so the count goes on.
  sql: `ALTER TABLE project_leads ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0);`,
}, {
  name: "protocol_chat_role_told",
  // The last role notice each chat was given, so a notice is sent once and a restart does not resend it.
  sql: `
    CREATE TABLE protocol_chat_role_told (
      agent_id TEXT PRIMARY KEY REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('none', 'lead')),
      project_id TEXT,
      revision INTEGER NOT NULL CHECK (revision >= 0)
    ) STRICT;
  `,
}, {
  name: "agent_identities",
  // Each agent's token, as a SHA-256 digest; the token itself is only in the agent's 0600 file.
  sql: `
    CREATE TABLE agent_identities (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      token_digest TEXT NOT NULL UNIQUE
    ) STRICT;
  `,
}, {
  name: "agent_links",
  // The agent tree: who started each lane, with what, and the report of its last ended turn. A project lead has no
  // row (it is the root). A lane's live state is the chat's own; only the last report is stored here.
  sql: `
    CREATE TABLE agent_links (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      parent_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('claude', 'terminal')),
      role TEXT NOT NULL,
      task_file TEXT,
      started_at TEXT NOT NULL,
      report_turn_id TEXT,
      report TEXT CHECK (report IN ('DONE', 'CHECKPOINT', 'BLOCKED', 'NONE', 'STOPPED')),
      report_line TEXT,
      result_path TEXT
    ) STRICT;
    CREATE INDEX agent_links_by_project ON agent_links (project_id, started_at);
  `,
}, {
  name: "protocol_chat_role_told_lane",
  // A lane is told its role like a lead is.
  sql: `
    ALTER TABLE protocol_chat_role_told RENAME TO previous_protocol_chat_role_told;
    CREATE TABLE protocol_chat_role_told (
      agent_id TEXT PRIMARY KEY REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('none', 'lead', 'lane')),
      project_id TEXT,
      revision INTEGER NOT NULL CHECK (revision >= 0)
    ) STRICT;
    INSERT INTO protocol_chat_role_told (agent_id, role, project_id, revision)
      SELECT agent_id, role, project_id, revision FROM previous_protocol_chat_role_told;
    DROP TABLE previous_protocol_chat_role_told;
  `,
}, {
  name: "agent_links_unsent_typing",
  // A Codex lane's terminal holds text its user has not sent with Enter; a lead send waits for it.
  // Kept across a server restart, as the terminal and Codex keep running. NULL: nothing typed since this column came.
  sql: `
    ALTER TABLE agent_links ADD COLUMN unsent_typing INTEGER CHECK (unsent_typing IN (0, 1));
  `,
}, {
  name: "agent_links_heard",
  // The report turn the chat that hears the lane last heard, so a report not heard yet is still sent after a restart.
  // Every report saved before this column came counts as heard, so an upgrade sends no old reports.
  sql: `
    ALTER TABLE agent_links ADD COLUMN heard_turn_id TEXT;
    UPDATE agent_links SET heard_turn_id = report_turn_id;
  `,
}, {
  name: "protocol_chat_model_windows",
  // A chat's windows are kept per model choice, so a switch never loses the window of the model
  // it goes back to (one row per chat was overwritten by every switch). The old rows move over as they are. The
  // context reading also keeps the model choice it was taken on, so the meter can say a change waits.
  sql: `
    CREATE TABLE protocol_chat_model_windows (
      agent_id TEXT NOT NULL REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      window INTEGER NOT NULL CHECK (window > 0),
      measured_model TEXT,
      PRIMARY KEY (agent_id, model)
    ) STRICT;
    INSERT INTO protocol_chat_model_windows (agent_id, model, window, measured_model)
      SELECT agent_id, model, window, measured_model FROM protocol_chat_model_window;
    DROP TABLE protocol_chat_model_window;
    ALTER TABLE protocol_chat_context ADD COLUMN model TEXT;
  `,
}, {
  name: "protocol_chat_queue",
  // A chat's queued messages, so a restart keeps them. turn_id: the turn a message is being delivered in; a row that
  // has one at a start may have reached the agent. Whether the queue is paused is not kept: after a start it always is.
  sql: `
    CREATE TABLE protocol_chat_queue (
      agent_id TEXT NOT NULL REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      id TEXT NOT NULL,
      text TEXT NOT NULL,
      effort TEXT NOT NULL,
      approvals INTEGER NOT NULL CHECK (approvals IN (0, 1)),
      turn_id TEXT,
      unconfirmed INTEGER NOT NULL CHECK (unconfirmed IN (0, 1)),
      PRIMARY KEY (agent_id, position)
    ) STRICT;
  `,
}, {
  name: "protocol_chat_restart_cut",
  sql: "ALTER TABLE protocol_chats ADD COLUMN restart_cut TEXT;",
}] as const;

export class DesktopMigrationRequired extends Error {}

export function pendingMigrations(db: Database) {
  const ledgerExists = db.query(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'",
  ).get();
  const expected = migrations.map((migration, index) => ({
    ...migration, version: index + 1, checksum: createHash("sha256").update(migration.sql).digest("hex"),
  }));
  const ledger = ledgerExists ? db.query<{ version: number; name: string; checksum: string }, []>(
    "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
  ).all() : [];
  for (const [index, row] of ledger.entries()) {
    const known = expected[index];
    if (!known || known.version !== row.version || known.name !== row.name || known.checksum !== row.checksum) {
      throw new Error("Database migration history diverges from this build. Upgrade to the build that wrote it or restore a compatible backup.");
    }
  }
  return expected.slice(ledger.length);
}

export function migrate(db: Database): void {
  for (const { version, name, checksum, sql } of pendingMigrations(db)) {
    db.transaction(() => {
      db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL) STRICT");
      db.exec(sql);
      db.run("INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)", [version, name, checksum]);
    })();
  }
}
