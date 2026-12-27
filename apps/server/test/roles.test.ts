import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookInput, Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";
import { InstalledClaude } from "../src/agents/claude/sdk.ts";
import { dueNotice, isUserPrompt, renderLane, renderLead, renderLeadEnded, type Role, type Told } from "../src/roles/notices.ts";
import { LANE_TEXT, LANEHOUSE_CONTRACT, LEAD_ENDED_TEXT, LEAD_TEXT } from "../src/roles/texts.ts";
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

// The Codex lane hears that Lanehouse commits for it; a regular lane does not hear the commit rule.
const BUILD_LANE_TEXT = "## Lanehouse role: build lane\nYou are a build lane in project \"app\", started by its lead \"Lead\". Work only in /w/lane-1.\nYou run as a chat inside Lanehouse, not as a plain terminal.\nThis notice replaces any earlier Lanehouse role notice in this conversation.\n- Your lead's messages arrive as your next message. You cannot start lanes.\n- End a turn that finishes the task, or needs your lead, with a last line\n  `STATUS: <WORD> <one line>`, where WORD is DONE, CHECKPOINT or BLOCKED, or your own project word,\n  after a `Result: <path>` line if you wrote a result file.\n- Questions go to your lead first. Permission cards go to the user in the app.\n- Push or merge only if the user asks.";

test("a Codex role explains commits in either mode and a regular lane gets the common role text", () => {
  const lane = { role: "build", root: "/x/app", lead: "Lead", worktree: "/w/lane-1" };
  expect(renderLane(lane)).toBe(BUILD_LANE_TEXT);
  expect(renderLane({ ...lane, codex: false })).toBe(BUILD_LANE_TEXT);
  const codex = renderLane({ ...lane, codex: true });
  expect(codex).toBe(`${BUILD_LANE_TEXT}\n- In Full access, commit your own work. In other modes, Lanehouse commits your worktree when you end a turn with STATUS: DONE.`);
});

// Lanehouse says only what it alone knows. No person's name, no reply style, no house rules.
test("no Lanehouse text names a person or sets a reply style", () => {
  for (const text of [LANEHOUSE_CONTRACT, LEAD_TEXT, LEAD_ENDED_TEXT, LANE_TEXT]) {
    expect(text).not.toMatch(/How you reply|flattery|Lead with the answer|Needs from you|bottom up/iu);
  }
});

test("the lead-ended text says who leads now or that it was stopped in the app", () => {
  expect(renderLeadEnded({ root: "/x/demo-app", revision: 2 }))
    .toContain("You no longer lead project \"demo-app\" (revision 2; it was stopped in the app).");
  expect(renderLeadEnded({ root: "/x/demo-app", revision: 3, newLead: "Plan \"the\"\nbatch" }))
    .toContain("(revision 3; \"Plan the batch\" leads it now)");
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
    expect(restWithout).toEqual(restWith);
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

test("the lead text points to waiting cards and leaves the decision to the user in the app", () => {
  const text = renderLead({ root: "/example/project", revision: 1 }, "/state/bin/lanehouse");
  expect(text).toContain("waiting permission cards");
  expect(text).toContain("Only the user answers them in the app");
});
