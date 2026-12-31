import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { version } from "../../../package.json";

async function run(...args: string[]) {
  const home = await mkdtemp(join(tmpdir(), "lanehouse-cli-help-"));
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", fileURLToPath(new URL("../../../bin/lanehouse", import.meta.url)), ...args], {
      env: { HOME: home, PATH: "/bin:/usr/bin" }, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(20_000),
    });
    const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await readdir(home)).not.toContain(".lanehouse");
    return { status, stdout, stderr };
  } finally { await rm(home, { recursive: true, force: true }); }
}

test.each(["--help", "help"])("lanehouse %s prints a short guide and exits cleanly", async (command) => {
  const { status, stdout, stderr } = await run(command);
  expect(status).toBe(0);
  expect(stderr).toBe("");
  for (const text of ["lanehouse", "--no-open", "open", "update", "--version", "docs/usage.md"]) expect(stdout).toContain(text);
  expect(stdout.trim().split("\n").length).toBeLessThanOrEqual(12);
}, 25_000);

test.each(["--version", "version"])("lanehouse %s prints only the installed version", async (command) => {
  expect(await run(command)).toEqual({ status: 0, stdout: `${version}\n`, stderr: "" });
}, 25_000);

test("an unknown app command points to help", async () => {
  const { status, stdout, stderr } = await run("unknown-command");
  expect(status).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("lanehouse --help");
}, 25_000);

test("lane and role still use their agent commands", async () => {
  const lane = await run("lane", "--help");
  expect(lane.status).toBe(0);
  expect(lane.stdout).toContain("Usage: lanehouse lane <verb>");
  const role = await run("role", "extra");
  expect(role.status).toBe(2);
  expect(role.stderr).toContain("Usage: lanehouse role");
}, 45_000);
