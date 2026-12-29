import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { safeParse } from "valibot";
import { EffortLevelSchema, SentEffortSchema } from "../../../../packages/contracts/src/domain.ts";
import { PROTOCOL_VERSION } from "../../../../packages/contracts/src/wire.ts";
import { readLiveLaunchState } from "../state.ts";
import {
  AGENT_API_PATH, AGENT_PROTOCOL_HEADER, type AgentErrorCode, type AgentReply, type AgentRequest, LaneNameSchema, shellWord,
  PASS_TEXT_LIMIT, type LeadAnswer, type StartArgs,
} from "./api.ts";
import { SERVER_URL_ENV, TOKEN_FILE_ENV } from "./identity.ts";

export const EXIT = { ok: 0, error: 1, usage: 2, notLead: 3, busy: 4, notFound: 5, timeout: 6, unreachable: 7 } as const;
const CODE_EXIT: Record<AgentErrorCode, number> = {
  NOT_LEAD: EXIT.notLead, BUSY: EXIT.busy, NOT_FOUND: EXIT.notFound, TIMEOUT: EXIT.timeout, USAGE: EXIT.usage,
  FAILED: EXIT.error, UNAVAILABLE: EXIT.unreachable,
};

export type CliIo = { env: NodeJS.ProcessEnv; out(line: string): void; err(line: string): void };
const processIo: CliIo = { env: process.env, out: (line) => console.log(line), err: (line) => console.error(line) };

class Unreachable extends Error {}
class NoIdentity extends Error {}
// The server this agent belongs to is another build; `shim` is that server's own CLI.
class OtherBuild extends Error {
  constructor(readonly protocol: number | undefined, readonly shim: string) { super("another Lanehouse build"); }
}

// `lanehouse role` and `lanehouse lane <verb>`, as an agent inside Lanehouse runs them. Returns the exit code.
export async function runAgentCli(args: readonly string[], io: CliIo = processIo): Promise<number> {
  const [command] = args;
  try {
    if (command === "role") {
      if (args.length !== 1) return usage(io, "Usage: lanehouse role");
      return await role(io);
    }
    if (command === "lane") return await lane(args.slice(1), io);
    return usage(io, "Usage: lanehouse role | lanehouse lane <verb>");
  } catch (error) {
    if (error instanceof NoIdentity) {
      io.err("not lead: this process has no Lanehouse identity (it was not started by Lanehouse, or its chat closed)");
      return EXIT.notLead;
    }
    if (error instanceof OtherBuild) {
      io.err(`Refused: this \`lanehouse\` (protocol ${PROTOCOL_VERSION}) is another Lanehouse build than the Lanehouse `
        + `server of this chat (protocol ${error.protocol ?? "none"}). Nothing was sent. Run the server's own CLI instead: `
        + [error.shim, ...args.map(shellWord)].join(" "));
      return EXIT.error;
    }
    if (error instanceof Unreachable) {
      io.err(`Lanehouse server unreachable: ${error.message}`);
      return EXIT.unreachable;
    }
    io.err(error instanceof Error ? error.message : String(error));
    return EXIT.error;
  }
}

export const LANE_HELP = `Usage: lanehouse lane <verb>   (for a project's lead chat inside Lanehouse, and a Claude lane it started)

  start --role <role> [--agent claude|codex] (--task <file> | --message <text>) [--here | --worktree new|<path>]
        [--name "<name>"] [--model <model>] [--effort <level>]
  draft --role <role> [--agent claude|codex] (--task <file> | --message <text>) [--here | --worktree new|<path>]
        [--name "<name>"] [--model <model>] [--effort <level>]
        the lead only: puts a Start a lane card in your chat instead: the user edits it and starts the lane, or
        cancels it
  list                                tab-separated: id, role, state, STATUS line, folder (or here), optional waiting detail
  send <lane> <text>
  answer <lane> <request> [--pick q1=o1,o3] [--text 'q2=Own text']
  pass <lane> <request> <reason> <suggestion>   up to ${PASS_TEXT_LIMIT} characters each
  wait <lane> [--timeout <seconds>]   default 300, at most 540
  read <lane>
  close <lane> [--remove-worktree]    remove a clean lane worktree, including files Git ignores, and keep its branch

A lane is a chat that Lanehouse runs: a Claude chat, or a Codex chat (--agent codex). <lane> is its id or the
first 8 characters of it. The lead controls every lane of its project. A lane controls only the lanes it started,
and those cannot start lanes.
Exit codes: 0 ok, 1 refused or failed (the message says why), 2 usage, 3 not lead, or the depth limit, 4 busy (wait first),
5 no such lane, 6 wait timed out, 7 Lanehouse unreachable. \`lanehouse lane start --help\` says more about lanes.`;

export const START_HELP = `Usage: lanehouse lane start --role <role> [--agent claude|codex] (--task <file> | --message <text>) [--here | --worktree new|<path>]
       [--name "<name>"] [--model <model>] [--effort <level>]

Opens a lane: a new chat in this project, started by you, its lead or a lane, with the task file or message as its first
message. A lane is a chat that Lanehouse runs: Claude, or Codex with --agent codex. Lanehouse does not check
the project; if the project's rules require plain terminals (for example because of the data in its repository), do not start a lane there.

With --agent codex the lane is a Codex chat inside Lanehouse, as a Claude lane is a Claude chat: its
approvals and questions reach the user as cards, and its report is the last message of each turn.
A lane inherits the mode of the chat that starts it.
A worktree Lanehouse made is trusted for the chat's run, even when its repository is not, so the repository's own
Codex settings load there; with --here or an existing path, the folder keeps the trust Codex has for it.
--model and --effort are checked against Codex's own model list.

  --role <role>       a short name, for example build, review, fix, check or research
  --name <name>       what the user sees the lane as: two to four words (default: the task file's name, or the
                      message's first six words)
  --agent <agent>     claude (the default) or codex
  --task <file>       the lane's first message is "Start the task in <file>."
  --message <text>    the lane's first message, as written
  --worktree new      a new git worktree for the lane, from the project's checkout (the default in a git repository)
  --worktree <path>   an existing worktree of this project
  --here              your own folder (needed when the project is not a git repository)
  --model <model>     the lane chat's model, an id from the chat menu's model list (default: the chat default)
  --effort <level>    low, medium, high, xhigh, max, ultra or persistent, as the model takes it (default: the
                      chat default). On Claude lanes the level is also the ceiling, so a skill cannot raise it.

A lane ends a turn that finishes or needs you with "STATUS: <WORD> <one line>": DONE, CHECKPOINT,
BLOCKED or its own project word.
Run \`lanehouse lane wait <lane>\` and then \`lanehouse lane read <lane>\`.`;

async function lane(args: readonly string[], io: CliIo): Promise<number> {
  const [verb, ...rest] = args;
  if (verb === undefined || verb === "--help" || verb === "-h" || verb === "help") {
    io.out(LANE_HELP);
    return verb === undefined ? EXIT.usage : EXIT.ok;
  }
  // Codex runs this at each turn end with its JSON as the last argument. Not in the help: no one types it.
  let parsed: ReturnType<typeof parseArgs<{ options: typeof LANE_OPTIONS; allowPositionals: true; args: string[] }>>;
  try {
    parsed = parseArgs({ args: [...rest], options: LANE_OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    return usage(io, `${error instanceof Error ? error.message : String(error)}\n\n${verb === "start" ? START_HELP : LANE_HELP}`);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.out(verb === "start" ? START_HELP : LANE_HELP);
    return EXIT.ok;
  }
  // An option of another verb (`close <lane> --here`) is a usage error before anything is sent.
  // Own keys only, so a verb such as `constructor` finds no options rather than an inherited property.
  const allowed = Object.hasOwn(VERB_OPTIONS, verb) ? VERB_OPTIONS[verb]! : [];
  const foreign = Object.keys(values).find((name) => !allowed.includes(name));
  if (foreign) return usage(io, `--${foreign} is not an option of lane ${verb}\n\n${verb === "start" ? START_HELP : LANE_HELP}`);
  const one = () => positionals.length === 1 ? positionals[0]! : undefined;
  switch (verb) {
    case "start": case "draft": {
      if (positionals.length || !values.role || (values.task === undefined) === (values.message === undefined)
        || (values.here && values.worktree !== undefined)) return usage(io, verb === "start" ? START_HELP : LANE_HELP);
      const { agent } = values;
      if (agent !== undefined && agent !== "claude" && agent !== "codex") {
        return usage(io, "--agent is claude or codex.");
      }
      const effort = safeParse(SentEffortSchema, values.effort ?? "default");
      if (!effort.success) {
        return usage(io, `--effort is one of ${EFFORTS.join(", ")}.`);
      }
      if (values.name !== undefined && !safeParse(LaneNameSchema, values.name).success) {
        return usage(io, "--name is one line of 1 to 80 characters.");
      }
      const worktree = values.here ? "here" : values.worktree === undefined || values.worktree === "new"
        ? values.worktree : resolve(values.worktree);
      const args: StartArgs = { role: values.role, ...(agent && { agent }), ...(worktree && { worktree }),
        ...(values.name !== undefined && { name: values.name }),
        ...(values.task !== undefined && { task: resolve(values.task) }),
        ...(values.message !== undefined && { message: values.message }),
        ...(values.model !== undefined && { model: values.model }),
        ...(values.effort !== undefined && { effort: effort.output }) };
      return exitFor(await call(io, { verb, ...args }), io);
    }
    case "list":
      if (positionals.length) return usage(io, LANE_HELP);
      return exitFor(await call(io, { verb: "list" }), io);
    case "send": {
      const [id, ...words] = positionals;
      if (!id || !words.length) return usage(io, "Usage: lanehouse lane send <lane> <text>");
      return exitFor(await call(io, { verb: "send", lane: id, text: words.join(" ") }), io);
    }
    case "answer": {
      const [lane, request] = positionals;
      const answers = leadAnswers(values.pick ?? [], values.text ?? []);
      if (positionals.length !== 2 || !lane || !request || !answers?.length) {
        return usage(io, "Replace OPTION with an option ID such as o1 (or o1,o3 for multiple choices), or use --text q1=your-answer.\n" + LANE_HELP);
      }
      return exitFor(await call(io, { verb, lane, request, answers }), io);
    }
    case "pass": {
      const [lane, request, reason, suggestion] = positionals;
      if (positionals.length !== 4 || !lane || !request || !reason?.trim() || !suggestion?.trim()) return usage(io, LANE_HELP);
      if (Math.max(reason.trim().length, suggestion.trim().length) > PASS_TEXT_LIMIT) {
        return usage(io, `The reason and suggestion can each be at most ${PASS_TEXT_LIMIT} characters.`);
      }
      return exitFor(await call(io, { verb, lane, request, reason, suggestion }), io);
    }
    case "wait": {
      const id = one();
      const timeout = values.timeout === undefined ? undefined : Number(values.timeout);
      if (!id || (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > 540))) {
        return usage(io, "Usage: lanehouse lane wait <lane> [--timeout <seconds, 1-540>]");
      }
      return exitFor(await call(io, { verb: "wait", lane: id, ...(timeout !== undefined && { timeout }) }), io);
    }
    case "read": case "close": {
      const id = one();
      if (!id) return usage(io, `Usage: lanehouse lane ${verb} <lane>${verb === "close" ? " [--remove-worktree]" : ""}`);
      const request = verb === "close" && values["remove-worktree"] ? { verb, lane: id, removeWorktree: true as const } : { verb, lane: id };
      return exitFor(await call(io, request), io);
    }
  }
  return usage(io, LANE_HELP);
}

const LANE_OPTIONS = {
  role: { type: "string" }, name: { type: "string" }, agent: { type: "string" }, task: { type: "string" }, message: { type: "string" },
  model: { type: "string" }, effort: { type: "string" },
  worktree: { type: "string" }, here: { type: "boolean" }, timeout: { type: "string" }, "remove-worktree": { type: "boolean" },
  pick: { type: "string", multiple: true }, text: { type: "string", multiple: true },
  help: { type: "boolean", short: "h" },
} as const;
const EFFORTS = ["default", ...EffortLevelSchema.options];
const VERB_OPTIONS: Record<string, readonly string[]> = {
  start: ["role", "name", "agent", "task", "message", "worktree", "here", "model", "effort"],
  draft: ["role", "name", "agent", "task", "message", "worktree", "here", "model", "effort"], wait: ["timeout"], close: ["remove-worktree"],
  answer: ["pick", "text"],
};

function leadAnswers(picks: string[], texts: string[]): LeadAnswer["answers"] | undefined {
  const answers = new Map<string, LeadAnswer["answers"][number]>();
  for (const [kind, values] of [["pick", picks], ["text", texts]] as const) {
    for (const value of values) {
      const parts = /^(q[1-4])=([\s\S]+)$/u.exec(value);
      if (!parts) return;
      const questionId = parts[1]!;
      const text = parts[2]!;
      const answer = answers.get(questionId) ?? { questionId, optionIds: [] };
      if (kind === "pick") {
        if (answer.optionIds.length || !/^o[1-4](?:,o[1-4])*$/u.test(text)) return;
        answer.optionIds = text.split(",");
      } else {
        if (answer.other !== undefined || !text.trim()) return;
        answer.other = text;
      }
      answers.set(questionId, answer);
    }
  }
  return [...answers.values()];
}

function usage(io: CliIo, text: string) {
  io.err(text);
  return EXIT.usage;
}

async function role(io: CliIo) {
  try {
    io.out(text(await call(io, { verb: "role" })));
    return EXIT.ok;
  } catch (error) {
    if (!(error instanceof NoIdentity)) throw error;
    io.out("none");
    return EXIT.ok;
  }
}

function text(reply: AgentReply) {
  if (!reply.ok) throw Object.assign(new Error(reply.text), { code: reply.code });
  return reply.text;
}

export function exitFor(reply: AgentReply, io: CliIo) {
  if (reply.ok) {
    io.out(reply.text);
    return EXIT.ok;
  }
  io.err(reply.text);
  return CODE_EXIT[reply.code];
}

// One verb call to the server this agent belongs to. The token file is the agent's identity; its state directory
// is two levels up (<stateDir>/agents/<id>.token), where the live launch record names the server's address. A chat
// uses LANEHOUSE_URL when present. The server checks the protocol before acting on the request.
function serverFromEnvironment(env: NodeJS.ProcessEnv) {
  const url = URL.parse(env[SERVER_URL_ENV] ?? "");
  // Loopback http only: the agent's token is never sent anywhere else.
  if (url?.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return;
  return { url: url.href, protocol: PROTOCOL_VERSION };
}

export async function call(io: CliIo, request: AgentRequest): Promise<AgentReply> {
  const tokenFile = io.env[TOKEN_FILE_ENV];
  if (!tokenFile || !isAbsolute(tokenFile)) throw new NoIdentity();
  const token = await readFile(tokenFile, "utf8").catch(() => undefined);
  if (!token) throw new NoIdentity();
  const launch = await readLiveLaunchState(dirname(dirname(tokenFile))).catch(() => undefined)
    ?? serverFromEnvironment(io.env);
  if (!launch) throw new Unreachable("no live launch record");
  // Checked before anything is sent: a server from before the protocol field acts on any call it can parse.
  if (launch.protocol !== PROTOCOL_VERSION) {
    throw new OtherBuild(launch.protocol, shellWord(join(dirname(dirname(tokenFile)), "bin", "lanehouse")));
  }
  let response: Response;
  try {
    response = await fetch(new URL(AGENT_API_PATH, launch.url), {
      method: "POST", headers: { authorization: `Bearer ${token.trim()}`, "content-type": "application/json",
        [AGENT_PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
      body: JSON.stringify(request),
    });
  } catch (error) {
    throw new Unreachable(error instanceof Error ? error.message : String(error));
  }
  if (response.status === 401) throw new NoIdentity();
  if (response.status === 400) return { ok: false, code: "USAGE", text: "Lanehouse refused the request as invalid" };
  if (response.status === 413) return { ok: false, code: "USAGE", text: "Lanehouse refused the request as too large (at most 32 KiB)" };
  if (!response.ok) throw new Unreachable(`HTTP ${response.status}`);
  return await response.json() as AgentReply;
}
