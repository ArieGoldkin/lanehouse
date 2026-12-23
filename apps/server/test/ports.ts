import { createHash, randomInt } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireOwnerLock } from "../src/owner.ts";
import { prepareStateDirectory } from "../src/state.ts";

const DEFAULT_FIRST_PORT = 47240;
const DEFAULT_LAST_PORT = 47259;
const [FIRST_PORT, LAST_PORT] = testPortRange();

function testPortRange(): [number, number] {
  const assigned = process.env.LANEHOUSE_TEST_PORT_RANGE;
  if (assigned !== undefined) {
    const range = /^(\d{1,5})-(\d{1,5})$/u.exec(assigned);
    const first = Number(range?.[1]);
    const last = Number(range?.[2]);
    if (!range || first < 47280 || first > last || last > 47289) {
      throw new Error("LANEHOUSE_TEST_PORT_RANGE must be a first-last range within 47280–47289");
    }
    return [first, last];
  }
  const last = Number(process.env.LANEHOUSE_TEST_LAST_PORT ?? DEFAULT_LAST_PORT);
  if (!Number.isInteger(last) || last < DEFAULT_FIRST_PORT || last > DEFAULT_LAST_PORT) {
    throw new Error("LANEHOUSE_TEST_LAST_PORT must be a port in 47240–47259");
  }
  return [DEFAULT_FIRST_PORT, last];
}
const coordination = join(tmpdir(), "lanehouse-test-coordination-" + process.getuid?.());
export interface PortLease {
  range: { portBase: number; portLimit: number };
  release(): void;
}

export async function reserveTestPorts(count = 1): Promise<PortLease> {
  await prepareStateDirectory(coordination);
  const candidates = LAST_PORT - FIRST_PORT - count + 2;
  if (candidates < 1) throw new Error("Not enough ports in the test range");
  const start = randomInt(candidates);
  for (let offset = 0; offset < candidates; offset++) {
    const portBase = FIRST_PORT + ((start + offset) % candidates);
    const range = { portBase, portLimit: portBase + count - 1 };
    const releases: (() => void)[] = [];
    try {
      for (let port = range.portBase; port <= range.portLimit; port++) {
        releases.push(await acquire("port-" + port));
        await checkFree(port);
      }
      return { range, release: () => { for (const release of releases.splice(0)) release(); } };
    } catch (error) {
      for (const release of releases) release();
      if (!busy(error) && (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
  throw new Error(`No free test ports in ${FIRST_PORT}–${LAST_PORT}`);
}

export async function reserveWebBuild(worktree: string): Promise<() => void> {
  await prepareStateDirectory(coordination);
  const name = "build-" + createHash("sha256").update(worktree).digest("hex");
  const until = performance.now() + 30_000;
  while (performance.now() < until) {
    try { return await acquire(name); }
    catch (error) {
      if (!busy(error)) throw error;
      await Bun.sleep(25);
    }
  }
  throw new Error("Timed out waiting for the web build fixture");
}

async function acquire(name: string) {
  const directory = join(coordination, name);
  await prepareStateDirectory(directory);
  return acquireOwnerLock(directory);
}

function busy(error: unknown) {
  return error instanceof Error && error.message.includes("already running");
}

function checkFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createServer((peer) => peer.destroy());
    socket.once("error", reject);
    socket.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      socket.close((error) => error ? reject(error) : resolve());
    });
  });
}
