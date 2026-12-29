import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { latestRelease, newer, releaseCheck } from "../src/release-check.ts";
import * as state from "../src/state.ts";

const data = { tag_name: "v0.10.0", draft: false, prerelease: false };
const fakeFetch = (request: (...args: Parameters<typeof fetch>) => Promise<Response>) =>
  Object.assign(request, { preconnect() {} });

test("checks the public endpoint with fixed headers and accepts stable numeric releases", async () => {
  const request = fakeFetch(async (url, options) => {
    expect(url).toBe("https://api.github.com/repos/ArieGoldkin/lanehouse/releases/latest");
    expect(options?.redirect).toBe("error");
    expect(new Headers(options?.headers).has("authorization")).toBe(false);
    expect(options?.body).toBeUndefined();
    return Response.json({ ...data, html_url: "https://example.invalid/" });
  });
  expect(await latestRelease(request)).toEqual({ version: "0.10.0", url: "https://github.com/ArieGoldkin/lanehouse/releases/tag/v0.10.0" });
  expect(newer("0.10.0", "0.9.0")).toBe(true);
  expect(newer("0.9.0", "0.10.0")).toBe(false);
});

test("shares one check across concurrent callers and restarts, saves opt-out and cools down failures", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lanehouse-release-test-"));
  let now = 0, count = 0;
  const request = fakeFetch(async () => {
    count++;
    if (count === 2) return new Response(null, { status: 503 });
    return Response.json(count === 1 ? data : { ...data, tag_name: "v0.1.0" });
  });
  const open = () => releaseCheck(directory, "0.1.0", request, () => now);
  try {
    const check = open();
    const results = await Promise.all([check(), check()]);
    expect(results.map(({ release }) => release?.version)).toEqual(["0.10.0", "0.10.0"]);
    expect(count).toBe(1);
    expect(statSync(join(directory, "release-check.json")).mode & 0o777).toBe(0o600);
    await check(false);
    now = 86_400_000;
    expect(await open()()).toEqual({ enabled: false, release: null });
    expect(count).toBe(1);
    expect(await open()(true)).toMatchObject({ enabled: true, release: { version: "0.10.0" } });
    expect(await open()()).toMatchObject({ enabled: true, release: { version: "0.10.0" } });
    expect(count).toBe(2);
    now += 86_400_000;
    expect(await open()()).toEqual({ enabled: true, release: null });
    expect(count).toBe(3);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("an answer arriving during the off save cannot turn the setting back on disk", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lanehouse-release-test-"));
  const requested = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const offSaving = Promise.withResolvers<void>();
  const allowOff = Promise.withResolvers<void>();
  const offSaved = Promise.withResolvers<void>();
  const write = state.writePrivateStateFile;
  const writes = spyOn(state, "writePrivateStateFile").mockImplementation(async (folder, file, contents) => {
    const saved = JSON.parse(contents);
    if (saved.enabled === false) {
      offSaving.resolve();
      await allowOff.promise;
      await write(folder, file, contents);
      offSaved.resolve();
      return;
    }
    if (saved.release) await offSaved.promise;
    await write(folder, file, contents);
  });
  try {
    let checkSignal: AbortSignal | null | undefined;
    const check = releaseCheck(directory, "0.1.0", fakeFetch(async (_url, options) => {
      checkSignal = options?.signal;
      requested.resolve();
      return response.promise;
    }));
    const checking = check();
    await requested.promise;
    const turningOff = check(false);
    await offSaving.promise;
    response.resolve(Response.json(data));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const abortedDuringSave = checkSignal?.aborted;
    allowOff.resolve();
    await Promise.all([turningOff, checking]);
    expect(JSON.parse(readFileSync(join(directory, "release-check.json"), "utf8")).enabled).toBe(false);
    expect(abortedDuringSave).toBe(true);
  } finally {
    allowOff.resolve();
    offSaved.resolve();
    writes.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the off setting is written after an already queued release answer", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lanehouse-release-test-"));
  const answerSaving = Promise.withResolvers<void>();
  const allowAnswer = Promise.withResolvers<void>();
  const write = state.writePrivateStateFile;
  const writes = spyOn(state, "writePrivateStateFile").mockImplementation(async (folder, file, contents) => {
    const saved = JSON.parse(contents);
    if (saved.release && saved.enabled !== false) {
      answerSaving.resolve();
      await allowAnswer.promise;
    }
    await write(folder, file, contents);
  });
  try {
    const check = releaseCheck(directory, "0.1.0", fakeFetch(async () => Response.json(data)));
    const checking = check();
    await answerSaving.promise;
    const turningOff = check(false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    allowAnswer.resolve();
    await Promise.all([turningOff, checking]);
    expect(JSON.parse(readFileSync(join(directory, "release-check.json"), "utf8")).enabled).toBe(false);
  } finally {
    allowAnswer.resolve();
    writes.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed off save restores the old setting and a later 404 clears the known release", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lanehouse-release-test-"));
  let now = 0;
  const write = state.writePrivateStateFile;
  const writes = spyOn(state, "writePrivateStateFile").mockImplementation((folder, file, contents) => {
    if (JSON.parse(contents).enabled === false) return Promise.reject(new Error("fixture write failed"));
    return write(folder, file, contents);
  });
  try {
    const check = releaseCheck(directory, "0.1.0", fakeFetch(async () =>
      now === 0 ? Response.json(data) : new Response(null, { status: 404 })), () => now);
    expect((await check()).release?.version).toBe("0.10.0");
    await expect(check(false)).rejects.toThrow("fixture write failed");
    expect(await check()).toMatchObject({ enabled: true, release: { version: "0.10.0" } });
    now = 86_400_000;
    expect(await check()).toEqual({ enabled: true, release: null });
    expect(JSON.parse(readFileSync(join(directory, "release-check.json"), "utf8")).release).toBeUndefined();
  } finally {
    writes.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});
