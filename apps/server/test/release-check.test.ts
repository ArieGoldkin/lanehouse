import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { latestRelease, newer, releaseCheck } from "../src/release-check.ts";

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
