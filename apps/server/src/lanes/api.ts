import { join } from "node:path";
import * as v from "valibot";
import { cleanChatTitle, IdSchema, SentEffortSchema } from "../../../../packages/contracts/src/domain.ts";
import { PROTOCOL_VERSION } from "../../../../packages/contracts/src/wire.ts";
import { ChatQuestionAnswerSchema } from "../../../../packages/contracts/src/chat.ts";
import { RESPONSE_HEADERS } from "../auth.ts";
import type { AgentIdentities } from "./identity.ts";

export const AGENT_API_PATH = "/api/agent/v1";
export const AGENT_BODY_BYTES = 32 * 1024;
// Every call carries the CLI's PROTOCOL_VERSION, and the server refuses another one or none (a CLI from before
// this header) before it acts. An agent's login shell can put another install's `lanehouse` first on PATH. A change
// to this API's verbs, options or meaning bumps PROTOCOL_VERSION.
export const AGENT_PROTOCOL_HEADER = "x-lanehouse-protocol";

// A path as one shell word: as is when it is plain, else single-quoted.
export function shellWord(path: string) { return /^[\w./-]+$/u.test(path) ? path : `'${path.replace(/'/gu, `'\\''`)}'`; }

// What a verb can fail with; the CLI maps each to its exit code.
export type AgentErrorCode = "NOT_LEAD" | "BUSY" | "NOT_FOUND" | "TIMEOUT" | "USAGE" | "FAILED" | "UNAVAILABLE";
export type AgentReply = { ok: true; text: string } | { ok: false; code: AgentErrorCode; text: string };

const lane = v.pipe(v.string(), v.regex(/^[0-9a-fA-F-]{8,36}$/u));
const text = v.pipe(v.string(), v.minLength(1), v.maxLength(16000), v.check((value) => value.trim().length > 0));
export const PASS_TEXT_LIMIT = 500;
const explanation = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(PASS_TEXT_LIMIT), v.regex(/^[^\p{Cc}]+$/u));
const path = v.pipe(v.string(), v.maxLength(1024), v.regex(/^\/[^\x00-\x1f\x7f]*$/u));
// A lane's name is its chat's title, so it is cleaned as one; a line break is refused, not removed.
export const LaneNameSchema = v.pipe(v.string(), v.regex(/^[^\x00-\x1f\x7f\u2028\u2029]*$/u), v.transform(cleanChatTitle),
  v.minLength(1), v.maxLength(80));
// `draft` puts the same lane as a card in the lead's chat, which the user edits and starts.
const StartSchema = v.pipe(
  v.strictObject({
    verb: v.picklist(["start", "draft"]),
    role: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,31}$/u)),
    agent: v.optional(v.picklist(["claude", "codex"])),
    worktree: v.optional(v.union([v.literal("here"), v.literal("new"), path])),
    name: v.optional(LaneNameSchema),
    task: v.optional(path),
    message: v.optional(text),
    // The lane chat's model and effort, checked against its agent's model list; absent: the chat's own default.
    model: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200), v.regex(/^[^\x00-\x1f\x7f]+$/u))),
    effort: v.optional(SentEffortSchema),
  }),
  v.check((args) => (args.task === undefined) !== (args.message === undefined), "Give exactly one of --task and --message"),
);
const RequestSchema = v.union([
  v.strictObject({ verb: v.literal("role") }),
  v.strictObject({ verb: v.literal("list") }),
  StartSchema,
  v.strictObject({ verb: v.literal("send"), lane, text }),
  v.strictObject({ verb: v.literal("answer"), lane, request: IdSchema,
    answers: v.pipe(v.array(v.omit(ChatQuestionAnswerSchema, ["skipped"])), v.minLength(1), v.maxLength(4)) }),
  v.strictObject({ verb: v.literal("pass"), lane, request: IdSchema, reason: explanation, suggestion: explanation }),
  v.strictObject({ verb: v.literal("wait"), lane,
    timeout: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(540))) }),
  v.strictObject({ verb: v.literal("read"), lane }),
  v.strictObject({ verb: v.literal("close"), lane, removeWorktree: v.optional(v.literal(true)) }),
]);
export type AgentRequest = v.InferOutput<typeof RequestSchema>;
export type StartArgs = Omit<v.InferOutput<typeof StartSchema>, "verb">;
export type LeadAnswer = Extract<AgentRequest, { verb: "answer" }>;
export type LeadPass = Extract<AgentRequest, { verb: "pass" }>;

// The verbs an agent may call. Each one is a server function the browser's buttons call too.
export type AgentVerbs = {
  role(agentId: string): AgentReply | Promise<AgentReply>;
  list(agentId: string): Promise<AgentReply>;
  start(agentId: string, args: StartArgs, isCurrent?: () => boolean): Promise<AgentReply>;
  draft(agentId: string, args: StartArgs, isCurrent?: () => boolean): Promise<AgentReply>;
  send(agentId: string, lane: string, text: string, isCurrent?: () => boolean): Promise<AgentReply>;
  answer(agentId: string, args: LeadAnswer, isCurrent: () => boolean): Promise<AgentReply>;
  pass(agentId: string, args: LeadPass): AgentReply;
  // `signal` aborts when the caller's connection is gone.
  wait(agentId: string, lane: string, timeoutS?: number, signal?: AbortSignal): Promise<AgentReply>;
  read(agentId: string, lane: string): Promise<AgentReply>;
  close(agentId: string, lane: string, removeWorktree?: true): Promise<AgentReply>;
};

function json(status: number, body: unknown) {
  return Response.json(body, { status, headers: RESPONSE_HEADERS });
}

// POST /api/agent/v1 with `Authorization: Bearer <agent token>`. Only an agent identity is accepted here: not the
// launch token, not a browser session. The caller is the agent the token belongs to; each verb checks its role.
// `holdOpen` lifts the server's idle timeout while a wait or worktree removal runs.
export async function agentApi(request: Request, identities: AgentIdentities, verbs: AgentVerbs,
  holdOpen?: () => void): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "Method not allowed" });
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(request.headers.get("authorization") ?? "")?.[1];
  const agentId = token && identities.agentFor(token);
  if (!agentId) return json(401, { error: "Unknown agent" });
  // 200 with ok:false is the one refusal a CLI from before the header prints as written (exit 1).
  const sent = request.headers.get(AGENT_PROTOCOL_HEADER);
  if (sent !== String(PROTOCOL_VERSION)) {
    const shim = shellWord(join(identities.binDirectory, "lanehouse"));
    return json(200, { ok: false, code: "FAILED", text: `Refused: this \`lanehouse\` is another Lanehouse build (protocol ${
      sent === null ? "none" : /^\d{1,6}$/u.test(sent) ? sent : "unknown"}) than the Lanehouse server of this chat (protocol ${PROTOCOL_VERSION}). `
      + `Nothing was changed. Run the server's own CLI with the same arguments instead: ${shim} lane ... (or ${shim} role)` });
  }
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > AGENT_BODY_BYTES) return json(413, { error: "Request too large" });
  const body = await request.arrayBuffer();
  if (body.byteLength > AGENT_BODY_BYTES) return json(413, { error: "Request too large" });
  let parsed: AgentRequest;
  try {
    parsed = v.parse(RequestSchema, JSON.parse(new TextDecoder().decode(body)));
  } catch {
    return json(400, { error: "Invalid request" });
  }
  const isCurrent = () => identities.agentFor(token) === agentId;
  if (!isCurrent()) return json(401, { error: "Unknown agent" });
  if (parsed.verb === "wait" || (parsed.verb === "close" && parsed.removeWorktree)) holdOpen?.();
  return json(200, await dispatch(parsed, agentId, verbs, request.signal, isCurrent));
}

function dispatch(request: AgentRequest, agentId: string, verbs: AgentVerbs, signal: AbortSignal, isCurrent: () => boolean): AgentReply | Promise<AgentReply> {
  switch (request.verb) {
    case "role": return verbs.role(agentId);
    case "list": return verbs.list(agentId);
    case "start": {
      const { verb: _verb, ...args } = request;
      return verbs.start(agentId, args, isCurrent);
    }
    case "draft": {
      const { verb: _verb, ...args } = request;
      return verbs.draft(agentId, args, isCurrent);
    }
    case "send": return verbs.send(agentId, request.lane, request.text, isCurrent);
    case "answer": return verbs.answer(agentId, request, isCurrent);
    case "pass": return verbs.pass(agentId, request);
    case "wait": return verbs.wait(agentId, request.lane, request.timeout, signal);
    case "read": return verbs.read(agentId, request.lane);
    case "close": return verbs.close(agentId, request.lane, request.removeWorktree);
  }
}
