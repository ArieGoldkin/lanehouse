import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const scenario = process.argv[2];
const send = (frame: object) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
const write = (frame: object) => process.stdout.write(send(frame));

for await (const line of createInterface({ input: process.stdin })) {
  const { jsonrpc, method, id, params, result, error } = JSON.parse(line);
  if (jsonrpc !== "2.0") process.exit(2);
  if (method === "initialize") {
    if (scenario === "silent") continue;
    if (params.protocolVersion !== 1) process.exit(2);
    const initialization = send({ id, result: { protocolVersion: scenario === "version" ? 2 : 1,
      cwd: process.cwd(), marker: process.env.ACP_MARKER, inherited: process.env.ACP_TEST_PARENT } });
    process.stdout.write(initialization + (scenario === "version" ? send({ method: "unexpected" }) : ""));
  } else if (method === "frames") {
    const frames = Buffer.from(send({ method: "update", params: { text: "🙂" } }) + send({ id, result: "ok" }));
    const split = frames.indexOf(Buffer.from("🙂")) + 2;
    process.stdout.write(frames.subarray(0, split));
    await Bun.sleep(25);
    process.stdout.write(frames.subarray(split));
  } else if (method === "oversize") {
    process.stdout.write(send({ id, result: "x".repeat(16 * 1024 * 1024) }));
  } else if (method === "garbage") {
    process.stdout.write("oops\n");
  } else if (method === "bad-response") {
    write({ id, result: "ok", error: { code: -32603, message: "error" } });
  } else if (method === "exit") {
    process.exit(7);
  } else if (method === "ask") {
    write({ method: "known", id, params: { value: 4 } });
    write({ method: "unknown", id: "incoming" });
    await Bun.sleep(10);
    write({ id, result: "asked" });
  } else if (method === "remember") {
    write({ method: "remembered", params });
  } else if (method === "error") {
    write({ id, error: { code: -32000, message: "Sign in required" } });
  } else if (method === "descendant") {
    const child = spawn(process.execPath, ["--no-env-file", "-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    write({ id, result: child.pid });
  } else if (method === undefined) {
    write({ method: "answered", params: { id, result, error } });
  }
}
