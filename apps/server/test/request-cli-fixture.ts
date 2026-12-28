import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export async function fakeRequestTools(dir: string, toolRoot = dir) {
  const bin = join(toolRoot, "request-tools");
  await mkdir(bin);
  for (const tool of ["gh", "glab"]) {
    await writeFile(join(bin, tool), `#!${process.execPath}
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
const [command, ...argv] = Bun.argv.slice(1);
const home = process.env.HOME;
const tool = command.split("/").at(-1);
const call = { argv, tool, cwd: process.cwd(), files: readdirSync(process.cwd()),
  keys: Object.keys(process.env).filter(key => /TOKEN|PROMPT|NOTIFIER|CHECK_UPDATE/.test(key)).sort(),
  ...(process.env.GH_TOKEN?.startsWith("fixture-merge-") && { mergeIdentity: process.env.GH_TOKEN.endsWith("-project") ? "project" : "gh" }) };
await Bun.write(home + "/request-call", JSON.stringify(call));
appendFileSync(home + "/request-calls", JSON.stringify(call) + "\\n");
const mergeRoute = tool === "gh" && (argv[0] === "auth" || argv[4]?.includes("/merge-async"));
function badArgs() {
  console.error("accepts 1 arg(s), received 0");
  process.exit(1);
}
if (tool === "gh" && !mergeRoute && (argv[4] !== "graphql" || argv[5] !== "--method")) badArgs();
let reply = await Bun.file(home + "/request-reply").json();
if (mergeRoute && !reply.merge) badArgs();
if (tool === "gh" && reply.merge && argv[0] === "auth") {
  console.log(reply.merge.auth?.output ?? "fixture-merge-private-cli");
  process.exit(0);
}
const isMerge = tool === "gh" && reply.merge && (argv.some(arg => arg.includes("query LanehouseMerge")) || argv[4]?.includes("/merge-async"));
if (isMerge) {
  const kind = argv.includes("PUT") ? "put" : argv.includes("GET") ? "poll" : call.mergeIdentity ?? "gh";
  reply = reply.merge[kind] ?? reply.merge.gh;
}
if (tool === "glab" && reply.gitlabMerge) {
  const { routes, project, afterPut } = reply.gitlabMerge;
  const endpoint = argv[6];
  const key = argv[5] + " " + endpoint;
  const wrote = afterPut && readFileSync(home + "/request-calls", "utf8").includes('"PUT"');
  reply = (wrote && afterPut[key]) || (process.env.GITLAB_TOKEN && project?.[key]) || routes[key] || { status: 404, body: {}, code: 1 };
}
if (reply.endpoints && reply.endpoints[argv.at(-1)]) reply = reply.endpoints[argv.at(-1)];
if (reply.byArgument) reply = argv.map(arg => reply.byArgument[arg]).find(Boolean) ?? reply;
if (reply.withChecks && argv.some(arg => arg.includes("statusCheckRollup"))) reply = reply.withChecks;
if (reply.oversize) reply.output = "x".repeat(600_000);
if (reply.branches) {
  const params = new URLSearchParams(argv.at(-1).split("?")[1]);
  reply = reply.branches[params.get("source_branch") + ":" + params.get("page")] ??
    { output: "", error: "Unexpected request page or branch", code: 1 };
}
if (reply.after && argv.includes("c0=fixture-cursor")) reply = reply.after;
if (reply.wait) await Bun.sleep(reply.wait);
if (reply.error) console.error(reply.error);
if (tool === "glab" && process.env.NO_PROMPT) console.log("WARNING: NO_PROMPT is deprecated. Use GLAB_NO_PROMPT.");
if (reply.prefix) console.log(reply.prefix);
console.log(reply.output ?? ("HTTP/2 " + (reply.status ?? 200) + "\\r\\n" + (reply.headers ?? "") + "\\r\\n" + JSON.stringify(reply.body)));
process.exit(reply.code ?? 0);
`, { mode: 0o700 });
  }
  return {
    env: { HOME: dir, USER: "fixture", PATH: bin + ":" + (process.env.PATH ?? ""), GH_TOKEN: "excluded", GITLAB_TOKEN: "excluded" },
    reply: (answer: object) => writeFile(join(dir, "request-reply"), JSON.stringify(answer)),
    call: async () => JSON.parse(await readFile(join(dir, "request-call"), "utf8")),
    calls: async (): Promise<{ argv: string[]; keys: string[] }[]> => (await readFile(join(dir, "request-calls"), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  };
}

export async function fakeMergeTools(dir: string) {
  // Keep the fake executable outside temporary checkouts that the production path guard excludes.
  const fixtures = join(homedir(), ".cache", "lanehouse-merge-tests");
  await mkdir(fixtures, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(fixtures, "request-"));
  try {
    const tools = await fakeRequestTools(dir, root);
    tools.env.PATH = join(root, "request-tools");
    await symlink(Bun.which("git")!, join(tools.env.PATH, "git"));
    return { ...tools, close: () => rm(root, { recursive: true, force: true }) };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

export const sha = "a".repeat(40);
export const githubRow = { number: 42, headRefOid: sha, state: "OPEN", isDraft: false,
  isCrossRepository: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" };
export const githubReply = (...nodes: object[]) => ({
  body: { data: { viewer: { login: "fixture" }, repository: { b0: { nodes, pageInfo: { hasNextPage: false } } } } },
});

export const githubRun = (name: string, conclusion: string | null, fields: object = {}) => ({
  __typename: "CheckRun", name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion, ...fields,
});
export const githubChecks = (nodes: object[], endCursor?: string, oid = sha) => ({
  ...githubRow, commits: { nodes: [{ commit: { id: "fixture-commit", oid, statusCheckRollup: {
    contexts: { nodes, totalCount: nodes.length, pageInfo: { hasNextPage: Boolean(endCursor), endCursor } },
  } } }] },
});
