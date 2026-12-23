// A real Lanehouse server in its own process. Each line on stdin blocks its event loop for that many milliseconds, once
// "blocked" is written; it stops when stdin closes.
import { writeSync } from "node:fs";
import { startServer } from "../src/server.ts";

const [stateDir, webRoot, portBase, portLimit] = Bun.argv.slice(2) as [string, string, string, string];
const launch = await startServer({ stateDir, webRoot, portBase: Number(portBase), portLimit: Number(portLimit) });
writeSync(1, "ready\n");
for await (const line of console) {
  writeSync(1, "blocked\n");
  Bun.sleepSync(Number(line));
}
await launch.stop();
process.exit();
