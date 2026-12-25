import { expect, test } from "bun:test";
import { getSessionMessages, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";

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
