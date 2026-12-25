import type { Database } from "bun:sqlite";
import type { ChatQuestionRequest, ChatTurnOutcome, ChatUsage, ChatView, SentEffort } from "../../../../packages/contracts/src/index.ts";

export type BindingStopReason = "conversation_reset" | "workspace_changed" | "session_changed";
export type ApprovalOutcome = "pending" | "allowed" | "denied" | "cancelled";
export type ProgramInputResult = {
  id: string; at: string; summary?: string; shortened?: true; state: "allowed" | "denied";
};
const inputResultPrefix = (turnId: string) => `input-result:${JSON.stringify(turnId)}`;
export type SavedQuestion = ChatQuestionRequest & {
  agentId: string;
  nativeId: string;
  answerLabels: string[][];
};

export type Binding = {
  agentId: string;
  nativeId: string;
  delivered: number;
  stopped: number;
  stopReason: BindingStopReason | null;
  turnId: string | null;
  commandId: string | null;
  outcome: ChatTurnOutcome | null;
};

export type CurrentBinding = Binding & {
  ordinal: number;
  boundaryAt: string | null;
  freshStart: number;
  freshIntentId: string | null;
};
export type ArchivedBinding = Omit<CurrentBinding, "stopped" | "stopReason" | "freshIntentId" | "freshStart">;
type FreshReservation = { agentId: string; turnId: string; commandId: string };

const fields = `agent_id AS agentId, native_id AS nativeId, delivered, stopped, stop_reason AS stopReason,
  turn_id AS turnId, command_id AS commandId, outcome, ordinal,
  boundary_at AS boundaryAt, fresh_start AS freshStart, fresh_intent_id AS freshIntentId`;
// A message waiting for the chat's next turn. `turnId`: the turn it is being delivered in.
export type QueuedMessage = {
  id: string; text: string; effort: SentEffort; approvals?: true; turnId?: string; unconfirmed?: true;
};
type Handoff = { agentId: string; terminalId: string; stage: "opening" | "starting" | "terminal" | "returning" };
type ContextUsage = NonNullable<ChatView["context"]>;
const handoffFields = "agent_id AS agentId, terminal_id AS terminalId, stage";

export class ConversationState {
  constructor(private readonly db: Database) {}

  get(agentId: string) {
    return this.db.query<CurrentBinding, [string]>(`SELECT ${fields} FROM protocol_chats WHERE agent_id = ?`).get(agentId) ?? undefined;
  }

  pending() {
    return this.db.query<CurrentBinding, []>(`SELECT ${fields} FROM protocol_chats WHERE outcome = 'running'`).all();
  }

  stopped() {
    return this.db.query<{ agentId: string }, []>("SELECT agent_id AS agentId FROM protocol_chats WHERE stopped = 1").all();
  }

  create(agentId: string) {
    this.db.run("INSERT INTO protocol_chats (agent_id, native_id) VALUES (?, ?)", [agentId, crypto.randomUUID()]);
  }

  segment(agentId: string, ordinal: number): CurrentBinding | undefined {
    const row = this.db.query<ArchivedBinding, [string, number]>(`SELECT agent_id AS agentId,
      native_id AS nativeId, delivered, turn_id AS turnId, command_id AS commandId, outcome, ordinal,
      boundary_at AS boundaryAt FROM protocol_chat_segments WHERE agent_id = ? AND ordinal = ?`).get(agentId, ordinal);
    if (row) return { ...row, stopped: 0, stopReason: null, freshIntentId: null, freshStart: 0 };
  }

  armFresh(agentId: string, intentId: string) {
    this.db.run("UPDATE protocol_chats SET fresh_intent_id = ? WHERE agent_id = ?", [intentId, agentId]);
  }

  cancelFresh(agentId: string, intentId: string) {
    return this.db.run("UPDATE protocol_chats SET fresh_intent_id = NULL WHERE agent_id = ? AND fresh_intent_id = ?",
      [agentId, intentId]).changes === 1;
  }

  reserveFresh(agentId: string, turnId: string, commandId: string) {
    this.db.run("INSERT INTO protocol_fresh_reservations VALUES (?, ?, ?)", [agentId, turnId, commandId]);
  }

  pendingFresh() {
    return this.db.query<FreshReservation, []>(`SELECT agent_id AS agentId, turn_id AS turnId,
      command_id AS commandId FROM protocol_fresh_reservations`).all();
  }

  dropFreshReservation(agentId: string, turnId: string) {
    this.db.run("DELETE FROM protocol_fresh_reservations WHERE agent_id = ? AND turn_id = ?", [agentId, turnId]);
  }

  // Called in the receipt transaction. Keep the old segment intact until the new binding owns the turn.
  rotateFresh(old: CurrentBinding, intentId: string, nativeId: string, turnId: string, commandId: string,
    at: string, archive: boolean) {
    // fresh_start records that the segment began with a rotation and must never gate behavior as a pending flag.
    const updated = this.db.run(`UPDATE protocol_chats SET native_id = ?, ordinal = ?, boundary_at = ?,
      fresh_intent_id = NULL, fresh_start = 1, delivered = 0, stopped = 0, stop_reason = NULL,
      turn_id = ?, command_id = ?, outcome = 'running'
      WHERE agent_id = ? AND native_id = ? AND ordinal = ? AND fresh_intent_id = ?
        AND EXISTS (SELECT 1 FROM protocol_fresh_reservations WHERE agent_id = ? AND turn_id = ? AND command_id = ?)
        AND NOT EXISTS (SELECT 1 FROM protocol_chat_handoffs WHERE agent_id = ?)
        AND NOT EXISTS (SELECT 1 FROM protocol_chat_segments WHERE native_id = ?)`,
    [nativeId, old.ordinal + Number(archive), archive ? at : old.boundaryAt, turnId, commandId,
      old.agentId, old.nativeId, old.ordinal, intentId, old.agentId, turnId, commandId, old.agentId, nativeId]);
    if (updated.changes !== 1) return;
    if (archive) this.db.run(`INSERT INTO protocol_chat_segments
      (agent_id, ordinal, native_id, delivered, turn_id, command_id, outcome, boundary_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [old.agentId, old.ordinal, old.nativeId, old.delivered, old.turnId, old.commandId, old.outcome, old.boundaryAt]);
    this.dropFreshReservation(old.agentId, turnId);
    this.db.run("DELETE FROM protocol_chat_context WHERE agent_id = ?", [old.agentId]);
    // The new conversation has heard no role notice: a lead is told again on this first message. A not-lead notice
    // still owed (told lead, no longer the lead) is kept, so the new conversation hears it.
    this.db.run(`DELETE FROM protocol_chat_role_told WHERE agent_id = ?1 AND NOT (role = 'lead'
      AND NOT EXISTS (SELECT 1 FROM project_leads WHERE agent_id = ?1))`, [old.agentId]);
    return this.get(old.agentId);
  }

  start(agentId: string, turnId: string, commandId: string | null) {
    this.db.run("UPDATE protocol_chats SET turn_id = ?, command_id = ?, outcome = 'running' WHERE agent_id = ?",
      [turnId, commandId, agentId]);
  }

  restoreTurn(binding: Binding, wakeId: string) {
    this.db.run("UPDATE protocol_chats SET turn_id = ?, command_id = ?, outcome = ? WHERE agent_id = ? AND turn_id = ?",
      [binding.turnId, binding.commandId, binding.outcome, binding.agentId, wakeId]);
  }

  finish(agentId: string, turnId: string, outcome: Exclude<ChatTurnOutcome, "running">, interruptedTurnId: string | null = turnId) {
    this.db.run("UPDATE protocol_chats SET outcome = ? WHERE agent_id = ? AND turn_id = ?", [outcome, agentId, turnId]);
    if (outcome === "cancelled" && interruptedTurnId !== null) {
      this.db.run(`INSERT OR IGNORE INTO protocol_interrupted_turns (agent_id, command_id, turn_id)
        SELECT agent_id, command_id, ? FROM protocol_chats
        WHERE agent_id = ? AND turn_id = ? AND command_id IS NOT NULL`, [interruptedTurnId, agentId, turnId]);
    }
  }

  interrupted(agentId: string, commandIds: string[]) {
    const rows = this.db.query<{ commandId: string; turnId: string }, [string, string]>(
      `SELECT command_id AS commandId, turn_id AS turnId FROM protocol_interrupted_turns
       WHERE agent_id = ? AND command_id IN (SELECT value FROM json_each(?))`,
    ).all(agentId, JSON.stringify(commandIds));
    return new Map(rows.map(({ commandId, turnId }) => [commandId, turnId]));
  }

  interruptedTurns(agentId: string, turnIds: string[]) {
    const rows = this.db.query<{ turn_id: string }, [string, string]>(
      `SELECT turn_id FROM protocol_interrupted_turns
       WHERE agent_id = ? AND turn_id IN (SELECT value FROM json_each(?))`,
    ).all(agentId, JSON.stringify(turnIds));
    return new Set(rows.map(({ turn_id }) => turn_id));
  }

  removeRequest(id: string) {
    this.db.run("DELETE FROM requests WHERE id = ?", [id]);
  }

  // The command that answers a saved question, kept with it until that answer is delivered.
  markAnswer(id: string, commandId: string) {
    this.db.run(`UPDATE requests SET body = json_set(body, '$.savedQuestion.answerCommandId', ?) WHERE id = ?`, [commandId, id]);
  }

  removeAnswered(commandId: string) {
    this.db.run(`DELETE FROM requests WHERE json_extract(body, '$.savedQuestion.answerCommandId') = ?`, [commandId]);
  }

  expireRequests() {
    this.db.run(`DELETE FROM requests WHERE agent_id IN (SELECT agent_id FROM protocol_chats)
      AND NOT EXISTS (SELECT 1 FROM protocol_chats c JOIN agents a ON c.agent_id = a.id
        JOIN sessions s ON a.session_id = s.id WHERE c.agent_id = requests.agent_id AND c.stopped = 0
        AND a.ended_at IS NULL AND s.closed_at IS NULL
        AND c.native_id = json_extract(requests.body, '$.savedQuestion.nativeId'))`);
  }

  saveQuestion(question: SavedQuestion, generation: string) {
    this.db.run(`UPDATE requests SET body = json_set(body, '$.generation', ?, '$.savedQuestion', json(?)) WHERE id = ?`,
      [generation, JSON.stringify(question), question.id]);
  }

  savedQuestions(): SavedQuestion[] {
    return this.db.query<{ question: string }, []>(`SELECT json_extract(body, '$.savedQuestion') AS question
      FROM requests WHERE json_type(body, '$.savedQuestion') = 'object' ORDER BY rowid`).all()
      .map(({ question }) => JSON.parse(question));
  }

  rebindQuestions(binding: Binding, generation: string) {
    this.db.run(`UPDATE requests SET body = json_set(body, '$.generation', ?) WHERE agent_id = ?
      AND json_extract(body, '$.savedQuestion.nativeId') = ?`, [generation, binding.agentId, binding.nativeId]);
  }

  registerApproval(binding: Binding, toolUseId: string) {
    return this.db.run(`INSERT OR IGNORE INTO protocol_tool_approvals VALUES (?, ?, ?, 'pending')`,
      [binding.agentId, binding.nativeId, toolUseId]).changes === 1;
  }

  settleApproval(binding: Binding, toolUseId: string, outcome: Exclude<ApprovalOutcome, "pending">) {
    return this.db.run(`UPDATE protocol_tool_approvals SET outcome = ?
      WHERE agent_id = ? AND native_id = ? AND tool_use_id = ? AND outcome = 'pending'`,
    [outcome, binding.agentId, binding.nativeId, toolUseId]).changes === 1;
  }

  approvals(binding: Binding, toolUseIds: string[]) {
    const rows = this.db.query<{ id: string; outcome: ApprovalOutcome }, [string, string, string]>(
      `SELECT tool_use_id AS id, outcome FROM protocol_tool_approvals
       WHERE agent_id = ? AND native_id = ? AND tool_use_id IN (SELECT value FROM json_each(?))`,
    ).all(binding.agentId, binding.nativeId, JSON.stringify(toolUseIds));
    return new Map(rows.map(({ id, outcome }) => [id, outcome]));
  }

  // Stdin has no separate provider history item. Save its bounded row preview under a distinct key in the
  // existing approval table. Older readers only look up their own tool IDs.
  saveProgramInput(binding: Binding, turnId: string, result: ProgramInputResult) {
    const { state, ...preview } = result;
    this.db.run("INSERT INTO protocol_tool_approvals VALUES (?, ?, ?, ?)",
      [binding.agentId, binding.nativeId, `${inputResultPrefix(turnId)}:${JSON.stringify(preview)}`, state]);
  }

  programInputs(binding: Binding, turnIds: string[]) {
    const prefixes = Object.fromEntries(turnIds.map((id) => [id, inputResultPrefix(id)]));
    const rows = this.db.query<{ turnId: string; preview: string; state: ProgramInputResult["state"] }, [string, string, string]>(`
      SELECT turns.key AS turnId, substr(tool_use_id, length(turns.value) + 2) AS preview, outcome AS state
      FROM json_each(?) AS turns JOIN protocol_tool_approvals
        ON tool_use_id >= turns.value || ':' AND tool_use_id < turns.value || ';'
      WHERE agent_id = ? AND native_id = ? ORDER BY protocol_tool_approvals.rowid
    `).all(JSON.stringify(prefixes), binding.agentId, binding.nativeId);
    return Map.groupBy(rows.map(({ turnId, preview, state }) => ({
      ...JSON.parse(preview) as Omit<ProgramInputResult, "state">, turnId, state,
    })), ({ turnId }) => turnId);
  }

  // Replaces the chat's whole queue (ten messages at most), so its rows are always exactly the queue.
  saveQueue(agentId: string, items: readonly QueuedMessage[]) {
    this.db.run("DELETE FROM protocol_chat_queue WHERE agent_id = ?", [agentId]);
    for (const [position, { id, text, effort, approvals, turnId, unconfirmed }] of items.entries()) {
      this.db.run(`INSERT INTO protocol_chat_queue (agent_id, position, id, text, effort, approvals, turn_id, unconfirmed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [agentId, position, id, text, effort, Number(!!approvals), turnId ?? null, Number(!!unconfirmed)]);
    }
  }

  queue(agentId: string): QueuedMessage[] {
    return this.db.query<{ id: string; text: string; effort: SentEffort; approvals: number; turnId: string | null; unconfirmed: number },
      [string]>(`SELECT id, text, effort, approvals, turn_id AS turnId, unconfirmed FROM protocol_chat_queue
        WHERE agent_id = ? ORDER BY position`).all(agentId)
      .map(({ id, text, effort, approvals, turnId, unconfirmed }) => ({ id, text, effort, ...(approvals && { approvals: true as const }),
        ...(turnId !== null && { turnId }), ...(unconfirmed && { unconfirmed: true as const }) }));
  }

  queuedChats() {
    return this.db.query<{ agentId: string }, []>("SELECT DISTINCT agent_id AS agentId FROM protocol_chat_queue").all();
  }

  // The message this turn delivered, found by the turn's id: two queued messages can have the same words.
  dropDelivered(turnId: string) {
    this.db.run("DELETE FROM protocol_chat_queue WHERE turn_id = ?", [turnId]);
  }

  dropClosedQueues() {
    this.db.run(`DELETE FROM protocol_chat_queue WHERE agent_id NOT IN (SELECT a.id FROM agents a
      JOIN sessions s ON a.session_id = s.id WHERE a.ended_at IS NULL AND s.closed_at IS NULL)`);
  }

  confirm(agentId: string) {
    this.db.run("UPDATE protocol_chats SET delivered = 1 WHERE agent_id = ?", [agentId]);
  }

  replaceEmptyNativeId(binding: Binding, nativeId: string) {
    return this.db.run(`UPDATE protocol_chats SET native_id = ?
      WHERE agent_id = ? AND native_id = ? AND turn_id = ? AND delivered = 0 AND stopped = 0
        AND NOT EXISTS (SELECT 1 FROM protocol_chat_segments WHERE native_id = ?)`,
    [nativeId, binding.agentId, binding.nativeId, binding.turnId, nativeId]).changes === 1;
  }

  saveUsage(agentId: string, turnId: string, usage: ChatUsage) {
    this.db.run(`INSERT OR REPLACE INTO protocol_turn_usage (agent_id, turn_id, input, output, cache_read, cache_write)
      VALUES (?, ?, ?, ?, ?, ?)`,
    [agentId, turnId, usage.input ?? null, usage.output ?? null, usage.cacheRead ?? null, usage.cacheWrite ?? null]);
  }

  usage(agentId: string, turnId: string): ChatUsage | undefined {
    const row = this.db.query<{
      input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null;
    }, [string, string]>(`SELECT input, output, cache_read AS cacheRead, cache_write AS cacheWrite
      FROM protocol_turn_usage WHERE agent_id = ? AND turn_id = ?`).get(agentId, turnId);
    if (row) return {
      input: row.input ?? undefined, output: row.output ?? undefined,
      cacheRead: row.cacheRead ?? undefined, cacheWrite: row.cacheWrite ?? undefined,
    };
  }

  saveContext(agentId: string, { used, limit, window, compactAt, model }: ContextUsage) {
    this.db.run(`INSERT OR REPLACE INTO protocol_chat_context (agent_id, used, "limit", window, compact_at, model)
      VALUES (?, ?, ?, ?, ?, ?)`, [agentId, used, limit, window || null, compactAt || null, model ?? null]);
  }

  context(agentId: string): ContextUsage | undefined {
    const row = this.db.query<{ used: number; limit: number; window: number | null; compactAt: number | null; model: string | null },
      [string]>('SELECT used, "limit", window, compact_at AS compactAt, model FROM protocol_chat_context WHERE agent_id = ?').get(agentId);
    if (!row) return;
    return {
      used: row.used, limit: row.limit,
      ...(row.window !== null && { window: row.window }), ...(row.compactAt !== null && { compactAt: row.compactAt }),
      ...(row.model !== null && { model: row.model }),
    };
  }

  // The model's context window last measured for this chat on one model choice ("default": Claude Code's own model),
  // one row per choice. Kept across a fresh start: it belongs to the model, not the conversation segment.
  // measured is the canonical name of the model it ran on, when known.
  contextWindow(agentId: string, model: string) {
    const row = this.db.query<{ window: number; measured: string | null }, [string, string]>(
      "SELECT window, measured_model AS measured FROM protocol_chat_model_windows WHERE agent_id = ? AND model = ?",
    ).get(agentId, model);
    if (!row) return;
    return { window: row.window, model, ...(row.measured !== null && { measured: row.measured }) };
  }

  saveContextWindow(agentId: string, model: string, window: number, measured?: string) {
    this.db.run(`INSERT OR REPLACE INTO protocol_chat_model_windows (agent_id, model, window, measured_model)
      VALUES (?, ?, ?, ?)`, [agentId, model, window, measured ?? null]);
  }

  // A model's own context window by window key ([1m] kept), shared by every chat of one account.
  modelWindow(account: string, model: string) {
    return this.db.query<{ window: number }, [string, string]>(
      "SELECT window FROM claude_account_model_window WHERE account = ? AND model = ?",
    ).get(account, model)?.window;
  }

  saveModelWindow(account: string, model: string, window: number) {
    this.db.run("INSERT OR REPLACE INTO claude_account_model_window (account, model, window) VALUES (?, ?, ?)",
      [account, model, window]);
  }

  handoff(agentId: string) {
    return this.db.query<Handoff, [string]>(
      `SELECT ${handoffFields} FROM protocol_chat_handoffs WHERE agent_id = ?`,
    ).get(agentId) ?? undefined;
  }

  terminalHandoff(terminalId: string) {
    return this.db.query<Handoff, [string]>(
      `SELECT ${handoffFields} FROM protocol_chat_handoffs WHERE terminal_id = ?`,
    ).get(terminalId) ?? undefined;
  }

  legacyHandoffs() {
    return this.db.query<Handoff, []>(
      `SELECT ${handoffFields} FROM protocol_chat_handoffs`,
    ).all();
  }

  sessionHasHandoff(sessionId: string) {
    return !!this.db.query("SELECT 1 FROM protocol_chat_handoffs h JOIN agents a ON a.id = h.agent_id WHERE a.session_id = ?")
      .get(sessionId);
  }

  endHandoff(terminalId: string) {
    this.db.run("DELETE FROM protocol_chat_handoffs WHERE terminal_id = ?", [terminalId]);
  }

  stop(agentId: string, reason: BindingStopReason | null = null) {
    this.db.run("UPDATE protocol_chats SET stopped = 1, stop_reason = ?, fresh_intent_id = NULL WHERE agent_id = ?", [reason, agentId]);
  }
}
