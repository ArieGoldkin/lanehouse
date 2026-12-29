import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { release } from "../../../scripts/release.ts";

function fixture(verify: (data: { publish: (mode: string) => string; git: (...args: string[]) => string; remote: string; calls: string[][] }) => void) {
  const folder = mkdtempSync(join(tmpdir(), "lanehouse-maintainer-test-"));
  const root = join(folder, "checkout"), remote = join(folder, "public.git");
  mkdirSync(root);
  const calls: string[][] = [];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("init", "--bare", remote);
    writeFileSync(join(root, "package.json"), '{"version":"0.2.0"}\n');
    writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## 0.2.0\n\n### New\n\nA note for users.\n\n## 0.1.0\n\nOlder notes.\n");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Release prep");
    git("push", remote, "main");
    let body: string | undefined;
    const url = "https://github.example.invalid/release/v0.2.0";
    const publish = (mode: string) => release(["0.2.0", mode], (file, args, input) => {
      if (file === "git") return git(...args);
      calls.push(args);
      if (args[1] === "view" && !body) throw new Error("No release");
      if (args[1] === "view") return JSON.stringify({ body, isDraft: false, isPrerelease: false, url });
      body = input;
      return url;
    }, remote);
    verify({ publish, git, remote, calls });
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

test("release dry-run previews the right changelog section and writes no tag or GitHub release", () => {
  fixture(({ publish, git, remote, calls }) => {
    const preview = publish("--dry-run");
    expect(preview).toContain(`Would publish v0.2.0 at ${git("rev-parse", "HEAD")}`);
    expect(preview).toContain("A note for users.");
    expect(preview).not.toContain("Older notes.");
    expect(git("tag")).toBe("");
    expect(git("ls-remote", "--tags", remote)).toBe("");
    expect(calls).toEqual([]);
  });
}, 20_000);

test("publishes once from the prepared commit and safely reuses its tag", () => {
  fixture(({ publish, git, remote, calls }) => {
    const result = publish("--publish");
    expect(git("ls-remote", "--tags", remote)).toBe(`${git("rev-parse", "HEAD")}\trefs/tags/v0.2.0`);
    expect(publish("--publish")).toBe(result);
    expect(calls.filter((args) => args[1] === "create")).toEqual([
      ["release", "create", "v0.2.0", "--repo", "ArieGoldkin/lanehouse", "--verify-tag", "--latest", "--title", "0.2.0", "--notes-file", "-"],
    ]);
  });
}, 20_000);

test("refuses a conflicting tag on the public remote before drafting a release", () => {
  fixture(({ publish, git, remote, calls }) => {
    const other = git("rev-parse", "HEAD^{tree}");
    git("tag", "v0.2.0", other);
    git("push", remote, "refs/tags/v0.2.0");
    expect(() => publish("--publish")).toThrow("Remote v0.2.0 already points to another commit");
    expect(git("ls-remote", "--tags", remote)).toBe(`${other}\trefs/tags/v0.2.0`);
    expect(calls).toEqual([]);
  });
}, 20_000);

test("refuses to publish from a dirty main", () => {
  fixture(({ publish, git, remote, calls }) => {
    writeFileSync(join(git("rev-parse", "--show-toplevel"), "untracked.md"), "Keep this draft");
    expect(() => publish("--publish")).toThrow("Run releases from a clean main checkout");
    expect(git("ls-remote", "--tags", remote)).toBe("");
    expect(calls).toEqual([]);
  });
}, 20_000);

test("refuses to publish when the public main has moved ahead", () => {
  fixture(({ publish, git, remote, calls }) => {
    const local = git("rev-parse", "HEAD");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Advance public main");
    git("push", remote, "main");
    git("update-ref", "refs/heads/main", local);
    expect(() => publish("--publish")).toThrow("Local main must match the public main branch");
    expect(git("ls-remote", "--tags", remote)).toBe("");
    expect(calls).toEqual([]);
  });
}, 20_000);
