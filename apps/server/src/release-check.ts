import { readFileSync } from "node:fs";
import { join } from "node:path";
import { privateStateFile } from "./owner.ts";
import { writePrivateStateFile } from "./state.ts";

const repo = "ArieGoldkin/lanehouse";
const releaseUrl = `https://api.github.com/repos/${repo}/releases/latest`;
const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/u;
export type Release = { version: string; url: string };

export async function latestRelease(request = fetch, signal = AbortSignal.timeout(2000)): Promise<Release | undefined> {
  const response = await request(releaseUrl, { signal, redirect: "error", headers: {
    accept: "application/vnd.github+json", "user-agent": "Lanehouse", "x-github-api-version": "2022-11-28",
  } });
  if (response.status === 404) return;
  if (!response.ok) throw new Error(`GitHub release check failed (${response.status})`);
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let body = "";
  for (let size = 0; reader;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.length) > 256_000) { await reader.cancel(); throw new Error("GitHub release response is too large"); }
    body += decoder.decode(value, { stream: true });
  }
  const data = JSON.parse(body + decoder.decode());
  const version = typeof data?.tag_name === "string" ? data.tag_name.slice(1) : "";
  if (data?.draft !== false || data?.prerelease !== false || !data.tag_name.startsWith("v") || !stable.test(version)) return;
  return { version, url: `https://github.com/${repo}/releases/tag/v${version}` };
}

export function newer(version: string, current: string) {
  if (!stable.test(version) || !stable.test(current)) return false;
  const before = current.split(".").map(Number), after = version.split(".").map(Number);
  const index = after.findIndex((part, i) => part !== before[i]);
  return index >= 0 && after[index]! > before[index]!;
}

export function releaseCheck(directory: string, version: string, request = fetch, now = Date.now) {
  const name = "release-check.json";
  const path = join(directory, name);
  let saved: { enabled?: boolean; checked?: number; release?: Release } = {};
  try { if (privateStateFile(path)) saved = JSON.parse(readFileSync(path, "utf8")) ?? {}; } catch { /* Optional cache. */ }
  let checking: Promise<void> | undefined;
  let abort: AbortController | undefined;
  return async (enabled?: boolean) => {
    if (enabled !== undefined) {
      saved.enabled = enabled;
      if (!enabled) abort?.abort();
      await writePrivateStateFile(directory, name, JSON.stringify(saved));
    }
    if (saved.enabled !== false && !checking && (saved.checked === undefined || now() - saved.checked >= 86_400_000)) {
      saved.checked = now();
      saved.release = undefined;
      abort = new AbortController();
      const signal = AbortSignal.any([AbortSignal.timeout(2000), abort.signal]);
      checking = writePrivateStateFile(directory, name, JSON.stringify(saved)).then(async () => {
        if (signal.aborted) return;
        const release = await latestRelease(request, signal);
        if (release && newer(release.version, version)) saved.release = release;
        await writePrivateStateFile(directory, name, JSON.stringify(saved));
      }).catch(() => {}).finally(() => { checking = undefined; });
    }
    if (saved.enabled !== false) await checking;
    const release = saved.release;
    return { enabled: saved.enabled !== false, release: saved.enabled !== false && release && newer(release.version, version) ? release : null };
  };
}
