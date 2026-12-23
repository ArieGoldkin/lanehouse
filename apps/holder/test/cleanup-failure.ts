import { Pty } from "../src/pty.ts";

// Exercise the holder's exit status while still reaping the fixture process.
const stop = Pty.prototype.stop;
Pty.prototype.stop = async function () {
  await stop.call(this);
  return false;
};
