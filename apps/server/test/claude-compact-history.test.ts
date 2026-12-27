import { expect, spyOn, test } from "bun:test";
import { getSessionMessages, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { appendFile, mkdir, mkdtemp, open, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InstalledClaude } from "../src/agents/claude/sdk.ts";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";
import { projectHistory, readHistory, readPeekHistory, readSavedHelper } from "../src/agents/claude/timeline.ts";
import { FakeClaude } from "./fake-claude.ts";

function transcript(partial = true) {
  const sessionId = crypto.randomUUID();
  const timestamp = "2026-05-10T12:00:00.000Z";
  const base = { sessionId, timestamp, isSidechain: false };
  const message = (type: "user" | "assistant", text: string, parentUuid: string | null) => {
    const uuid = crypto.randomUUID();
    return { ...base, type, uuid, parentUuid, message: { id: uuid, role: type, content: [{ type: "text", text }] } };
  };
  const start = message("user", "Earlier prompt", null);
  const reply = message("assistant", "Earlier reply", start.uuid);
  const kept = message("user", "Preserved prompt", reply.uuid);
  const before = message("assistant", "Preserved reply", kept.uuid);
  const uuid = crypto.randomUUID();
  const boundary = { ...base, type: "system", subtype: "compact_boundary", uuid, parentUuid: null,
    logicalParentUuid: before.uuid, level: "info", content: "Provider metadata",
    compactMetadata: { trigger: "auto", preTokens: 768002, postTokens: 126497, cumulativeDroppedTokens: 641505,
      durationMs: 147, precomputed: true, ...(partial && {
        preservedSegment: { headUuid: kept.uuid, anchorUuid: uuid, tailUuid: before.uuid },
        preservedMessages: { anchorUuid: uuid, uuids: [kept.uuid, before.uuid], allUuids: [kept.uuid, before.uuid] },
      }) } };
  const attachment = { ...base, type: "attachment", uuid: crypto.randomUUID(), parentUuid: uuid,
    attachment: { type: "compact" } };
  const after = message("user", "Later prompt", attachment.uuid);
  const end = message("assistant", "Later reply", after.uuid);
  return { sessionId, start, reply, kept, before, boundary, attachment, after, end,
    records: [start, reply, kept, before, boundary, attachment, after, end] };
}

function sessionStore(entries: SessionStoreEntry[]) {
  return { append: async () => { throw new Error("A history read cannot write a transcript"); }, load: async () => entries };
}

test.each([true, false])("installed SDK omits the pre-compaction conversation (preserved segment %s)", async (partial) => {
  const { sessionId, start, reply, kept, before, boundary, after, end, records } = transcript(partial);
  const options = { dir: import.meta.dir, sessionStore: sessionStore(records) };
  const plain = await getSessionMessages(sessionId, options);
  expect(plain.map(({ uuid }) => uuid)).toEqual(partial ? [kept.uuid, before.uuid, after.uuid, end.uuid] : [after.uuid, end.uuid]);
  expect(plain.some(({ uuid }) => uuid === start.uuid || uuid === reply.uuid)).toBe(false);
  const withSystem = await getSessionMessages(sessionId, { ...options, includeSystemMessages: true });
  const projected = withSystem.find(({ uuid }) => uuid === boundary.uuid);
  expect(projected).toBeDefined();
  expect(projected).not.toHaveProperty("subtype");
  expect(projected).not.toHaveProperty("compactMetadata");
});

async function withTranscript(id: string, records: SessionStoreEntry[],
  run: (port: InstalledClaude, cwd: string, path: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-compaction-")));
  try {
    const cwd = join(dir, "workspace");
    const config = join(dir, "agent-data");
    const folder = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/gu, "-"));
    await mkdir(cwd, { mode: 0o700 });
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const path = join(folder, id + ".jsonl");
    await writeFile(path, records.map((entry) => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
    const port = new InstalledClaude(new ClaudeProcesses(dir), { environment: { CLAUDE_CONFIG_DIR: config } });
    await run(port, cwd, path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a saved foreground helper has the same details identity when opened after compaction", async () => {
  const { sessionId, start, reply, kept } = transcript();
  const call = { ...reply, message: { id: reply.uuid, role: "assistant", content: [
    { type: "tool_use", id: "toolu_shelf", name: "Agent", input: { description: "Check shelves" } },
  ] } };
  const result = { ...kept, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_shelf", content: "Done" }] },
    toolUseResult: { status: "completed", agentId: "a123abc", prompt: "Check all the shelves", totalDurationMs: 1200,
      content: [{ type: "text", text: "Checked shelves" }] } };
  await withTranscript(sessionId, [start, call, result], async (installed, cwd) => {
    const port = new FakeClaude();
    port.save(sessionId, cwd, []);
    port.history.compacted = async (id) => installed.history.compacted?.(id, cwd) as ReturnType<typeof port.history.compacted>;
    const binding = { agentId: crypto.randomUUID(), nativeId: sessionId, commandId: null, turnId: null,
      outcome: "completed" as const, delivered: 1, stopped: 0, stopReason: null };
    const saved = await readSavedHelper(port, binding, cwd, "helper:toolu_shelf");
    expect(saved).toMatchObject({
      id: "a123abc", prompt: "Check all the shelves", result: "Checked shelves",
    });
    expect(saved).not.toHaveProperty("elapsed");
  });
});

test.each([true, false])("cold history restores order and counts across a compaction (preserved segment %s)", async (partial) => {
  const { sessionId, start, reply, kept, before, boundary, attachment, after, end, records } = transcript(partial);
  // The logical parent isn't necessarily the line immediately above the boundary.
  records.splice(4, 0, ...Array.from({ length: 10 }, () => ({ ...attachment, uuid: crypto.randomUUID(),
    parentUuid: before.uuid, attachment: { type: "example", value: "é".repeat(4096) } })));
  await withTranscript(sessionId, records, async (port, cwd) => {
    const history = await port.history.compacted?.(sessionId, cwd);
    expect(history?.map(({ uuid }) => uuid)).toEqual([start.uuid, reply.uuid, kept.uuid, before.uuid, boundary.uuid, after.uuid, end.uuid]);
    expect(history?.[4]).toMatchObject({ type: "system", olderReadable: true, compaction: { beforeTokens: 768002, afterTokens: 126497 } });
    expect(await port.history.compacted?.(sessionId, cwd)).toBe(history);
  });
});

test.each(["attachment", "meta"])("a last saved boundary appears after its non-displayed %s parent", async (kind) => {
  const { sessionId, start, reply, kept, before, boundary, attachment, records } = transcript();
  const internal = { ...attachment, uuid: crypto.randomUUID(), parentUuid: before.uuid,
    ...(kind === "meta" && { type: "user", isMeta: true, message: { role: "user", content: "Internal prompt" } }) };
  boundary.logicalParentUuid = internal.uuid;
  await withTranscript(sessionId, [...records.slice(0, 4), internal, boundary, attachment], async (port, cwd) => {
    const history = await port.history.compacted?.(sessionId, cwd);
    expect(history?.map(({ uuid }) => uuid)).toEqual([start.uuid, reply.uuid, kept.uuid, before.uuid, boundary.uuid]);
    expect(history?.at(-1)).toMatchObject({ olderReadable: true });
  });
});

test("the provider's ordered preserved list can reconnect rows with a shared raw parent", async () => {
  const { sessionId, start, reply, kept, before, boundary, after, end, records } = transcript();
  before.parentUuid = reply.uuid;
  const native = await getSessionMessages(sessionId, { dir: import.meta.dir, sessionStore: sessionStore(records) });
  expect(native.map(({ uuid }) => uuid)).toEqual([kept.uuid, before.uuid, after.uuid, end.uuid]);
  await withTranscript(sessionId, records, async (port, cwd) => {
    const withOlder = await port.history.compacted?.(sessionId, cwd);
    expect(withOlder?.map(({ uuid }) => uuid)).toEqual([start.uuid, reply.uuid, kept.uuid, before.uuid, boundary.uuid, after.uuid, end.uuid]);
  });
});

test("a provider-marked summary alone does not make older conversation readable", async () => {
  const { sessionId, start, boundary, attachment, after, end } = transcript(false);
  const summary = { ...start, isCompactSummary: true };
  boundary.logicalParentUuid = summary.uuid;
  await withTranscript(sessionId, [summary, boundary, attachment, after, end], async (port, cwd) => {
    const history = await port.history.compacted?.(sessionId, cwd);
    expect(history?.[0]).toMatchObject({ uuid: summary.uuid, isCompactSummary: true });
    expect(history?.find(({ uuid }) => uuid === boundary.uuid)).toMatchObject({ compaction: { beforeTokens: 768002 } });
    expect(history?.find(({ uuid }) => uuid === boundary.uuid)).not.toHaveProperty("olderReadable");
  });
});

test("the installed SDK marks both typed local commands and output but history keeps the commands", async () => {
  const { sessionId, start, reply } = transcript();
  let parentUuid = reply.uuid;
  let time = Date.parse(reply.timestamp);
  const user = (content: string, isMeta = false) => {
    const row = { ...start, parentUuid, uuid: crypto.randomUUID(), timestamp: new Date(time += 1_000).toISOString(),
      message: { role: "user", content }, isMeta };
    parentUuid = row.uuid;
    return row;
  };
  const caveat = () => user("<local-command-caveat>Caveat: The messages below were generated by the user while running local commands. DO NOT respond to these messages or otherwise consider them in your response unless the user explicitly asks you to.</local-command-caveat>", true);
  const records: SessionStoreEntry[] = [start, reply, caveat()];
  const model = user("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>");
  const modelOutput = user("<local-command-stdout>Model changed</local-command-stdout>");
  records.push(model, modelOutput, caveat());
  const compact = user("<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>");
  const compactOutput = user("<local-command-stdout>Compacted</local-command-stdout>");
  const cwd = await realpath(import.meta.dir);
  const saved = await getSessionMessages(sessionId, { dir: cwd, includeSystemMessages: true,
    sessionStore: sessionStore([...records, compact, compactOutput]) });
  for (const { uuid } of [model, modelOutput, compact, compactOutput]) {
    expect(saved.find((message) => message.uuid === uuid)).toHaveProperty("isCompletedLocalCommand", true);
  }
  const port = new FakeClaude();
  port.save(sessionId, cwd, saved);
  const binding = { agentId: crypto.randomUUID(), nativeId: sessionId, commandId: compact.uuid, turnId: crypto.randomUUID(),
    outcome: "completed" as const, delivered: 1, stopped: 0, stopReason: null };
  const timeline = await readHistory(port, binding, cwd, Date.now, () => new Map());
  expect(timeline.rows.map(({ text }) => text)).toEqual(["Earlier prompt", "Earlier reply", "/model opus", "/compact"]);
  expect(timeline.lastReply()).toMatchObject({ text: "", turnId: binding.turnId });
  expect(await readPeekHistory(port, binding, cwd)).toMatchObject({ state: "ready", reply: { text: "Earlier reply" } });
});

test("repeated boundaries stay in native order across a long transcript", async () => {
  const first = transcript();
  const second = transcript();
  const prepend = Array.from({ length: 10_380 }, () => ({ ...first.attachment,
    uuid: crypto.randomUUID(), parentUuid: first.start.uuid, attachment: { type: "example" } }));
  const again = second.records.map((entry) => ({ ...entry, sessionId: first.sessionId,
    ...(entry.uuid === second.start.uuid && { parentUuid: first.end.uuid }) }));
  const foreign = { ...second.boundary, uuid: crypto.randomUUID(), logicalParentUuid: first.end.uuid };
  const side = { ...first.boundary, uuid: crypto.randomUUID(), logicalParentUuid: first.end.uuid, isSidechain: true };
  await withTranscript(first.sessionId, [...prepend, ...first.records, foreign, side, ...again], async (port, cwd) => {
    const history = await port.history.compacted?.(first.sessionId, cwd);
    expect(history?.filter(({ compaction }) => !!compaction).map(({ uuid }) => uuid))
      .toEqual([first.boundary.uuid, second.boundary.uuid]);
    expect(history?.filter(({ type }) => type !== "system")).toHaveLength(12);
    expect(history?.[0]?.uuid).toBe(first.start.uuid);
    expect(history?.at(-1)?.uuid).toBe(second.end.uuid);
  });
});

test("a transcript symlink cannot be used to extend saved history", async () => {
  const { sessionId, records } = transcript();
  await withTranscript(sessionId, records, async (port, cwd, path) => {
    const other = join(cwd, "other.jsonl");
    await writeFile(other, records.map((entry) => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
    await rm(path);
    await symlink(other, path);
    expect(await port.history.compacted?.(sessionId, cwd)).toBeUndefined();
  });
});

test.each(["append", "rewrite"] as const)("review F6: a transcript %s during reading", async (change) => {
  const { sessionId, start, end, boundary, records } = transcript();
  await withTranscript(sessionId, records, async (port, cwd, path) => {
    const witness = await open(path);
    const prototype: { stat(): Promise<Stats> } = Object.getPrototypeOf(witness);
    await witness.close();
    const uuid = crypto.randomUUID();
    const added = { ...end, uuid, parentUuid: end.uuid, message: { ...end.message, id: uuid } };
    const stat = prototype.stat;
    let changed = false;
    const spy = spyOn(prototype, "stat").mockImplementation(async function (this: typeof prototype) {
      const result = await stat.call(this);
      if (!changed) {
        changed = true;
        if (change === "append") await appendFile(path, JSON.stringify(added) + "\n");
        else {
          await writeFile(path, records.map((row) => JSON.stringify(row).replace("Earlier prompt", "Altered prompt")).join("\n") + "\n");
          await utimes(path, 1, 1);
        }
      }
      return result;
    });
    try {
      const first = await port.history.compacted?.(sessionId, cwd);
      expect(changed).toBe(true);
      if (change === "rewrite") expect(first).toBeUndefined();
      else {
        expect(first?.[0]?.uuid).toBe(start.uuid);
        expect(first?.some(({ uuid }) => uuid === boundary.uuid)).toBe(true);
        expect(first?.at(-1)?.uuid).toBe(end.uuid);
        expect((await port.history.compacted?.(sessionId, cwd))?.at(-1)?.uuid).toBe(added.uuid);
      }
    } finally {
      spy.mockRestore();
    }
  });
});

test("review F7: one record just over 8 MiB keeps the older messages and boundary", async () => {
  const { sessionId, start, before, attachment, boundary, records } = transcript();
  const large = { ...attachment, uuid: crypto.randomUUID(), parentUuid: before.uuid,
    attachment: { type: "example", payload: "x".repeat(8 * 1024 * 1024 + 1) } };
  await withTranscript(sessionId, [...records.slice(0, 4), large, ...records.slice(4)], async (port, cwd) => {
    const history = await port.history.compacted?.(sessionId, cwd);
    expect(history?.[0]?.uuid).toBe(start.uuid);
    expect(history?.find(({ uuid }) => uuid === boundary.uuid)?.olderReadable).toBe(true);
  });
});

test("saved question results map answers to items without displaying provider instructions", async () => {
  const { sessionId, start, reply } = transcript();
  const ask = { ...reply, message: { ...reply.message, content: [{ type: "tool_use", name: "AskUserQuestion", id: "toolu_answer",
    input: { questions: [{ question: "Which side?" }, { question: "Which color?" }] } }] } };
  const lead = "Answered by the lead, not by the user. This is not the user's approval. South";
  const result = { ...start, uuid: crypto.randomUUID(), parentUuid: ask.uuid, toolUseResult: { answers: { "Which side?": lead, "Which color?": "Blue" } },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_answer", content: `${lead}. Read the answers carefully.` }] } };
  await withTranscript(sessionId, [start, ask, result], async (port, cwd) => {
    const rows = await port.history.compacted?.(sessionId, cwd);
    const timeline = projectHistory(rows ?? [], 0, { nativeId: sessionId, delivered: 1, stopped: 0, stopReason: null,
      outcome: "completed", commandId: start.uuid, turnId: start.uuid, agentId: crypto.randomUUID() }, Date.now, () => new Map());
    expect(timeline.rows.find(({ question }) => question)?.question?.items).toEqual([
      { text: "Which side?", answer: lead }, { text: "Which color?", answer: "Blue" },
    ]);
  });
});

test("cold SDK history keeps the short result of a completed foreground agent", async () => {
  const { sessionId, start, reply } = transcript();
  const toolUseId = "toolu_saved_helper";
  const call = { ...reply, message: { ...reply.message,
    content: [{ type: "tool_use", id: toolUseId, name: "Agent", input: { description: "Check sums" } }] } };
  const result = { ...start, uuid: crypto.randomUUID(), parentUuid: call.uuid,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "Raw result" }] },
    toolUseResult: { status: "completed", content: [{ type: "text", text: "Sums agree\nAdditional detail" }] } };
  await withTranscript(sessionId, [start, call, result], async (port, cwd) => {
    const history = await port.history.compacted?.(sessionId, cwd);
    expect(history).toBeDefined();
    const timeline = projectHistory(history!, 0, { nativeId: sessionId, agentId: crypto.randomUUID(), turnId: start.uuid,
      commandId: start.uuid, outcome: "completed", delivered: 1, stopped: 0, stopReason: null }, Date.now, () => new Map());
    expect(timeline.rows.filter(({ role }) => role === "notice").map(({ text }) => text))
      .toEqual(["Check sums · Finished · Sums agree"]);
  });
});
