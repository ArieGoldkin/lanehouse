import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function fakeRequestTools(dir: string) {
  const bin = join(dir, "request-tools");
  await mkdir(bin);
  for (const tool of ["gh", "glab"]) {
    await writeFile(join(bin, tool), `#!${process.execPath}
import { appendFileSync, readdirSync } from "node:fs";
const [command, ...argv] = Bun.argv.slice(1);
const home = process.env.HOME;
const tool = command.split("/").at(-1);
const call = { argv, tool, cwd: process.cwd(), files: readdirSync(process.cwd()),
  keys: Object.keys(process.env).filter(key => /TOKEN|PROMPT|NOTIFIER|CHECK_UPDATE/.test(key)).sort() };
await Bun.write(home + "/request-call", JSON.stringify(call));
appendFileSync(home + "/request-calls", JSON.stringify(call) + "\\n");
if (tool === "gh" && (argv[4] !== "graphql" || argv[5] !== "--method")) {
  console.error("accepts 1 arg(s), received 0");
  process.exit(1);
}
let reply = await Bun.file(home + "/request-reply").json();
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
    calls: async (): Promise<{ argv: string[] }[]> => (await readFile(join(dir, "request-calls"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)),
  };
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
