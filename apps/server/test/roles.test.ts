import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookInput, Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";
import { InstalledClaude } from "../src/agents/claude/sdk.ts";
import { dueNotice, isUserPrompt, renderLane, renderLead, renderLeadEnded, type Role, type Told } from "../src/roles/notices.ts";
import { CLAUDE_LIMITS_TEXT, LANE_TEXT, LANEHOUSE_CONTRACT, LEAD_ENDED_TEXT, LEAD_TEXT } from "../src/roles/texts.ts";
import { FakeQuery } from "./fake-claude.ts";

const none: Role = { kind: "none" };
const lead = (revision: number, projectId = "p"): Role => ({ kind: "lead", projectId, revision });
const lane: Role = { kind: "lane", projectId: "p", role: "build", parentAgentId: "a" };
const told = (role: Told["role"], revision: number, projectId: string | null = "p"): Told => ({ role, projectId, revision });

test.each([
  ["a plain chat never told", none, undefined, false, undefined],
  ["a plain chat told it no longer leads", none, told("none", 2), false, undefined],
  ["a new lead", lead(1), undefined, false, "lead"],
  ["a lead told at this revision", lead(3), told("lead", 3), false, undefined],
  ["a lead told at an older revision", lead(3), told("lead", 1), false, "lead"],
  ["a lead told for another project", lead(3, "q"), told("lead", 3), false, "lead"],
  ["a lead told it no longer led", lead(3), told("none", 2), false, "lead"],
  ["a former lead", none, told("lead", 1), false, "none"],
  ["a lead after compaction", lead(3), told("lead", 3), true, "lead"],
  ["a former lead after compaction", none, told("none", 2), true, "none"],
  ["a plain chat after compaction", none, undefined, true, undefined],
  ["a new lane", lane, undefined, false, "lane"],
  ["a lane already told", lane, told("lane", 0), false, undefined],
  ["a lane after compaction", lane, told("lane", 0), true, "lane"],
  ["a lane last told a lead notice", lane, told("lead", 2), false, "lane"],
] as const)("dueNotice: %s", (_name, current, last, again, expected) => {
  expect(dueNotice(current, last, again)).toBe(expected);
});

test("the lead text names the project, its root and revision, and lists the lane commands", () => {
  const text = renderLead({ root: "/Users/a/projects/demo-app", revision: 4 });
  expect(text).toStartWith("## Lanehouse role: project lead\n"
    + "You lead project \"demo-app\" (/Users/a/projects/demo-app), revision 4.");
  expect(text).not.toMatch(/\{\w+\}/u);
  for (const verb of ["start", "list", "read", "send", "wait", "close"]) expect(text).toContain(`lane ${verb}`);
  expect(text).toContain("A lane is a chat Lanehouse starts for you");
  expect(text).not.toContain("Claude Agent SDK");
});

test("the lane text names its role, project, lead and worktree, says it is a chat and how it reports", () => {
  const text = renderLane({ role: "research", root: "/x/demo-app", lead: "Plan \"the\"\nbatch", worktree: "/w/lane-1" });
  expect(text).toStartWith("## Lanehouse role: research lane\n"
    + "You are a research lane in project \"demo-app\", started by its lead \"Plan the batch\". Work only in /w/lane-1.\n"
    + "You run as a chat inside Lanehouse, not as a plain terminal.");
  expect(text).toContain("`STATUS: <WORD> <one line>`, where WORD is DONE, CHECKPOINT or BLOCKED, or your own project word");
  expect(text).not.toContain("DONE|CHECKPOINT|BLOCKED");
  expect(text).toContain("You cannot start lanes.");
  expect(text).not.toMatch(/\{\w+\}/u);
});

// The Codex lane hears that Lanehouse commits for it; the Claude lane's text is exactly what it was before that.
const CLAUDE_LANE_BEFORE_S2 = "## Lanehouse role: build lane\nYou are a build lane in project \"app\", started by its lead \"Lead\". Work only in /w/lane-1.\nYou run as a chat inside Lanehouse, not as a plain terminal.\nThis notice replaces any earlier Lanehouse role notice in this conversation.\n- Your lead's messages arrive as your next message. You cannot start lanes.\n- End a turn that finishes the task, or needs your lead, with a last line\n  `STATUS: <WORD> <one line>`, where WORD is DONE, CHECKPOINT or BLOCKED, or your own project word,\n  after a `Result: <path>` line if you wrote a result file.\n- Tool approvals and questions go to the user in the app; wait for them.";

test("a Codex lane is told not to run git commit, as Lanehouse commits on STATUS: DONE; a Claude lane's text is unchanged", () => {
  const lane = { role: "build", root: "/x/app", lead: "Lead", worktree: "/w/lane-1" };
  expect(renderLane(lane)).toBe(CLAUDE_LANE_BEFORE_S2);
  expect(renderLane({ ...lane, codex: false })).toBe(CLAUDE_LANE_BEFORE_S2);
  const codex = renderLane({ ...lane, codex: true });
  expect(codex).toBe(`${CLAUDE_LANE_BEFORE_S2}\n- Do not run git commit: Lanehouse commits your worktree when you end a turn with STATUS: DONE.`);
});

// Lanehouse says only what it alone knows. No person's name, no reply style, no house rules.
test("no Lanehouse text names a person or sets a reply style", () => {
  for (const text of [LANEHOUSE_CONTRACT, CLAUDE_LIMITS_TEXT, LEAD_TEXT, LEAD_ENDED_TEXT, LANE_TEXT]) {
    expect(text).not.toMatch(/How you reply|flattery|Lead with the answer|Needs from you|bottom up/iu);
  }
});

test("the lead-ended text says who leads now or that it was stopped in the app", () => {
  expect(renderLeadEnded({ root: "/x/demo-app", revision: 2 }))
    .toContain("You no longer lead project \"demo-app\" (revision 2; it was stopped in the app).");
  expect(renderLeadEnded({ root: "/x/demo-app", revision: 3, newLead: "Plan \"the\"\nbatch" }))
    .toContain("(revision 3; \"Plan the batch\" leads it now)");
});

test("a Claude chat hears what its sandbox keeps from it, and the way out", () => {
  const text = CLAUDE_LIMITS_TEXT.replace(/\s+/gu, " ");
  for (const said of ["ssh keys", "code host logins", "you cannot push a branch", "commands to run", "switch this chat to Full access",
    "Do not try it or look for a way around it"]) {
    expect(text).toContain(said);
  }
});

test("the contract says only that the chat is in Lanehouse, how roles arrive, and that the project wins", () => {
  expect(LANEHOUSE_CONTRACT).toStartWith("# Lanehouse\n");
  expect(LANEHOUSE_CONTRACT).toContain("With none, you are a plain chat");
  expect(LANEHOUSE_CONTRACT).toContain("`lanehouse role` prints your role");
  expect(LANEHOUSE_CONTRACT.split("\n")).toHaveLength(4);
});

// Nothing here depends on a plugin. CTK_CONTRACT=off is a plain value the CLI child gets; a HOME with no
// ~/.claude at all and one with a plugin folder give the same env and options.
test("chats get CTK_CONTRACT=off and the same options whether or not a plugin is installed", async () => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-plugin-")));
  try {
    const bin = join(sandbox, "bin");
    await mkdir(bin, { mode: 0o700 });
    await writeFile(join(bin, "claude"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    const withoutPlugin = join(sandbox, "home-without-plugin");
    const withPluginHome = join(sandbox, "home-with-plugin");
    await mkdir(withoutPlugin);
    await mkdir(join(withPluginHome, ".claude", "plugins", "cache", "example-marketplace", "contract"), { recursive: true });
    const seen = new Map<string, Options>();
    for (const home of [withoutPlugin, withPluginHome]) {
      const installed = new InstalledClaude(new ClaudeProcesses(join(sandbox, "state")), {
        loginShellPath: bin, environment: { HOME: home, PATH: bin },
        loadSdk: () => ({
          query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
            seen.set(home, options);
            return new FakeQuery(prompt, options, () => {});
          },
          getSessionInfo: async () => undefined,
          getSessionMessages: async () => [],
        }),
      });
      const query = installed.query({
        prompt: (async function* () {})(), options: { cwd: sandbox, settings: { outputStyle: "default" } },
        owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() }, exited: () => {},
      });
      await query.close();
    }
    const without = seen.get(withoutPlugin)!;
    const withPlugin = seen.get(withPluginHome)!;
    expect(without.env).toEqual({ HOME: withoutPlugin, PATH: bin, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1", CTK_CONTRACT: "off" });
    const { env: a, spawnClaudeCodeProcess: _a, ...restWithout } = without;
    const { env: b, spawnClaudeCodeProcess: _b, ...restWith } = withPlugin;
    expect({ ...a, HOME: "" }).toEqual({ ...b, HOME: "" });
    // The isolation settings name each HOME's own paths; with HOME taken out, the options match.
    const homeless = (options: object, home: string) => JSON.parse(JSON.stringify(options).replaceAll(home, "<HOME>"));
    expect(homeless(restWithout, withoutPlugin)).toEqual(homeless(restWith, withPluginHome));
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test.each([
  ["the SDK prompt in this session", { source: "sdk" }, true],
  ["a prompt typed in this session", { source: "user" }, true],
  ["a task notification", { source: "system" }, false],
  ["a loop wakeup", { source: "loop_wakeup" }, false],
  ["a scheduled wakeup", { source: "schedule_wakeup" }, false],
  ["a polled event", { source: "poll_event" }, false],
  ["another session", { source: "sdk", session_id: "other" }, false],
  ["no source, the text that was sent", {}, true],
  ["no source, other text", { prompt: "wake up" }, false],
] as const)("isUserPrompt: %s", (_name, overrides, expected) => {
  const input = { hook_event_name: "UserPromptSubmit", session_id: "native", transcript_path: "/t", cwd: "/w",
    prompt: "Hello", ...overrides } as HookInput;
  expect(isUserPrompt(input, "native", "Hello")).toBe(expected);
});

test("isUserPrompt: a child agent's prompt never takes the notice", () => {
  const input = { hook_event_name: "UserPromptSubmit", session_id: "native", transcript_path: "/t", cwd: "/w",
    prompt: "Hello", source: "sdk", agent_id: "child-1" } as HookInput;
  expect(isUserPrompt(input, "native", "Hello")).toBe(false);
});

test("the lead text names the server's own lanehouse by path in every lane command", () => {
  const text = renderLead({ root: "/x/demo-app", revision: 1 }, "/state/bin/lanehouse");
  expect(text).toContain("`/state/bin/lanehouse lane --help`");
  expect(text).toContain("`/state/bin/lanehouse lane start --role");
  expect(text).toContain("`/state/bin/lanehouse lane list`");
  expect(text).toContain("`/state/bin/lanehouse lane close <lane> --remove-worktree`");
  expect(text).not.toContain("{lanehouse}");
});
