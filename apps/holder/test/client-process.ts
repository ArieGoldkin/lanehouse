import { HolderClient } from "@lanehouse/holder-client";
import { decodeBytes } from "@lanehouse/contracts/holder";

const [directory, terminalId] = Bun.argv.slice(2);
if (!directory || !terminalId) throw new Error("Missing fixture arguments");
const client = await HolderClient.connect(directory);
client.onFrame((frame) => {
  if (frame.type !== "terminal" || frame.kind !== "output") return;
  const output = Buffer.from(decodeBytes(frame.data, frame.bytes)).toString();
  if (output.includes("READY")) process.send?.({ output, seq: frame.seq });
});
await client.rpc("attach", { terminalId, epoch: client.epoch, control: true });
await client.closed;
