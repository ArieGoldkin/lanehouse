import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = "ArieGoldkin/lanehouse";
const origin = `https://github.com/${repo}.git`;
type Run = (file: string, args: string[], input?: string) => string;

export function release(args: string[], run: Run, remote = origin) {
  const [version, mode, extra] = args.filter((arg) => arg !== "--");
  if (!version || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version) ||
      (mode !== "--dry-run" && mode !== "--publish") || extra !== undefined) {
    throw new Error("Usage: bun run release -- VERSION (--dry-run | --publish)");
  }
  const git = (...command: string[]) => run("git", command);
  if (git("branch", "--show-current") !== "main" || git("status", "--porcelain", "--untracked-files=all")) {
    throw new Error("Run releases from a clean main checkout");
  }
  const head = git("rev-parse", "HEAD");
  const tag = `v${version}`, ref = `refs/tags/${tag}`;
  const refs = new Map(git("ls-remote", remote, "refs/heads/main", ref).split("\n").map((row) => {
    const [commit, name] = row.split("\t");
    return [name, commit];
  }));
  if (refs.get("refs/heads/main") !== head) throw new Error("Local main must match the public main branch");
  if (refs.has(ref) && refs.get(ref) !== head) throw new Error(`Remote ${tag} already points to another commit`);
  let local: string | undefined;
  try { local = git("rev-parse", "--verify", "--quiet", ref); } catch { /* The tag has not been made locally. */ }
  if (local && local !== head) throw new Error(`Local ${tag} already points to another commit`);
  const pkg = JSON.parse(git("show", `${head}:package.json`));
  if (pkg.version !== version) throw new Error(`Set package.json to ${version} and land it on main first`);
  const changelog = git("show", `${head}:CHANGELOG.md`);
  const heading = `## ${version}`;
  const blocks = changelog.split(/(?=^## )/mu);
  const notes = blocks.find((block) => block.split(/\r?\n/u, 1)[0] === heading)?.slice(heading.length).trim();
  if (!notes) throw new Error(`Land a finalized ${heading} entry in CHANGELOG.md first`);
  if (mode === "--dry-run") return `Would publish ${tag} at ${head} to ${repo} with these notes:\n\n${notes}`;
  if (!local) git("tag", tag, head);
  if (!refs.has(ref)) git("push", remote, `${ref}:${ref}`);
  let existing: string | undefined;
  try { existing = run("gh", ["release", "view", tag, "--repo", repo, "--json", "body,isDraft,isPrerelease,url"]); } catch { /* Publish below. */ }
  if (existing) {
    const found = JSON.parse(existing);
    if (found.isDraft || found.isPrerelease || found.body.trim() !== notes) throw new Error(`GitHub release ${tag} already exists with different details`);
    return found.url as string;
  }
  return run("gh", ["release", "create", tag, "--repo", repo, "--verify-tag", "--latest", "--title", version, "--notes-file", "-"], notes + "\n");
}

if (import.meta.main) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  try {
    console.log(release(Bun.argv.slice(2), (file, args, input) =>
      execFileSync(file, args, { cwd: root, input, encoding: "utf8" }).trim()));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
