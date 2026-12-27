import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDictation } from "../src/dictation.ts";

let folder: string | undefined;
afterAll(async () => { if (folder) await rm(folder, { recursive: true, force: true }); });

async function unavailable() {
  if (process.platform !== "darwin" || Number(release().split(".")[0]) < 25) return "requires macOS 26 or later";
  const selection = Bun.spawnSync(["/usr/bin/xcode-select", "-p"], { stderr: "ignore" });
  if (!selection.success) return "no developer tools selected";
  const developer = selection.stdout.toString().trim();
  const xcode = developer.endsWith("/Contents/Developer");
  const swiftc = join(developer, xcode ? "Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc" : "usr/bin/swiftc");
  const sdk = join(developer, xcode ? "Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk" : "SDKs/MacOSX.sdk");
  if (!existsSync(swiftc) || !existsSync(sdk)) return "requires a Swift compiler and macOS SDK";
  folder = await mkdtemp(join(tmpdir(), "real-dictation-"));
  const inventory = join(folder, "installed-model");
  const fixture = fileURLToPath(new URL("./fixtures/dictation-model.swift", import.meta.url));
  const compile = Bun.spawnSync([swiftc, "-sdk", sdk, "-parse-as-library", fixture, "-o", inventory], { timeout: 40_000 });
  if (!compile.success && compile.stderr.toString().includes("cannot find 'SpeechTranscriber'")) return "the selected SDK lacks SpeechTranscriber";
  if (!compile.success) throw new Error("Could not build the speech model eligibility check: " + compile.stderr.toString());
  const model = Bun.spawnSync([inventory], { timeout: 5000 });
  if (model.exitCode === 77) return "on-device en-US speech model is not installed";
  if (!model.success) throw new Error("Could not query the installed speech models");
}

function pcm(wav: ArrayBuffer) {
  const data = new DataView(wav);
  for (let at = 12; at + 8 <= data.byteLength;) {
    const size = data.getUint32(at + 4, true);
    if (data.getUint32(at) === 0x64617461) return wav.slice(at + 8, at + 8 + size);
    at += 8 + size + (size % 2);
  }
  throw new Error("Speech fixture WAV has no PCM data");
}

const why = await unavailable();
(why ? test.skip : test)(why ? "real Swift dictation: " + why : "real Swift helper probes and transcribes local PCM", async () => {
  const helper = await buildDictation(folder!, AbortSignal.timeout(65_000));
  expect(helper).toBeDefined();
  const probe = Bun.spawnSync([...helper!, "--probe"], { timeout: 8000 });
  expect(probe.exitCode).toBe(0);
  for (const bytes of [0, 3200]) {
    const silent = Bun.spawnSync([...helper!, "--prepared"], { stdin: new Uint8Array(bytes), timeout: 8000 });
    expect(silent.exitCode).toBe(0);
    expect(silent.stdout.toString().trim().split("\n").map(line => JSON.parse(line))).toEqual([{ ready: true }, { done: true }]);
  }
  const wav = join(folder!, "sentence.wav");
  const speech = Bun.spawnSync(["/usr/bin/say", "-v", "Samantha", "-o", wav,
    "--file-format=WAVE", "--data-format=LEI16@16000", "The yellow bird sits on a wooden fence."], { timeout: 10_000 });
  expect(speech.success).toBe(true);
  const input = pcm(await Bun.file(wav).arrayBuffer());
  for (const args of [helper!, [...helper!, "--prepared"]]) {
    const child = Bun.spawn([...args], { stdin: new Blob([input, new Uint8Array(32000)]), stdout: "pipe",
      stderr: "ignore", signal: AbortSignal.timeout(12_000) });
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const frames = output.trim().split("\n").map(line => JSON.parse(line));
    expect(frames[0]).toEqual({ ready: true });
    expect(frames.at(-1)).toEqual({ done: true });
    expect(frames.some(frame => /yellow bird.*wooden fence/iu.test(frame.text ?? ""))).toBe(true);
  }
}, 100_000);
