import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadVerified } from "../../../scripts/download-verified.ts";

const body = "the archive";
const sha256 = Bun.CryptoHasher.hash("sha256", body, "hex");
let dir: string;
let server: ReturnType<typeof Bun.serve>;
let requests = 0;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lanehouse-download-"));
  requests = 0;
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: ({ url }) => {
    requests++;
    return url.endsWith("/missing") ? new Response("", { status: 404 }) : new Response(body);
  } });
});
afterEach(async () => {
  await server.stop(true);
  await rm(dir, { recursive: true, force: true });
});

test("the first download on a Mac is accepted, and the second use downloads nothing", async () => {
  const path = join(dir, "cache/archive.zip");
  expect(await downloadVerified(path, server.url.href, sha256, "Electron")).toBe(path);
  expect(await Bun.file(path).text()).toBe(body);
  await downloadVerified(path, server.url.href, sha256, "Electron");
  expect(requests).toBe(1);
});

test("a file that does not match is refused and removed, and a failed download leaves none", async () => {
  const path = join(dir, "archive.zip");
  await expect(downloadVerified(path, server.url.href, "0".repeat(64), "Electron")).rejects.toThrow("does not match the published SHA-256");
  expect(await Bun.file(path).exists()).toBe(false);
  await expect(downloadVerified(path, server.url.href + "missing", sha256, "Electron")).rejects.toThrow("Could not download Electron");
  expect(await Bun.file(path).exists()).toBe(false);
});
