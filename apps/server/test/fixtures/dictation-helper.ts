import { writeFileSync } from "node:fs";

const [behavior, pidFile] = Bun.argv.slice(2);
if (pidFile) writeFileSync(pidFile, String(process.pid));
if (behavior === "crash") process.exit(1);
if (behavior === "before-words" || behavior === "late-failure") {
  await Bun.stdin.stream().getReader().read();
  if (behavior === "late-failure") await Bun.sleep(650);
  process.exit(1);
}
if (behavior === "silent") await Bun.sleep(60_000);
if (behavior === "bad") process.stdout.write("not-json\n");
else process.stdout.write('{"ready":true}\n');
if (behavior === "slow") await Bun.sleep(60_000);
const input = Bun.stdin.stream().getReader();
for (;;) {
  const { done, value } = await input.read();
  if (done) break;
  if (value.length) process.stdout.write('{"text":"first words"}\n');
}
process.stdout.write('{"text":"finished words"}\n{"done":true}\n');
