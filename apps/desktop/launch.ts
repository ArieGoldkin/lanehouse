import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { version } from "../../package.json";
import { discoverPairing } from "../server/src/discovery.ts";
import { readLiveLaunchState, validateStateDirectory } from "../server/src/state.ts";

async function locate(directory: string, ports: string[]) {
  const deadline = performance.now() + 20_000;
  let started = false;
  do {
    const launch = await readLiveLaunchState(directory);
    if (launch) {
      if (launch.version !== version) return { error: "Another version of Lanehouse is already running." };
      const address = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/$/.exec(launch.url);
      if (!address || Number(address[1]) > 65535 || Number(address[1]) === 80) break;
      const response = await fetch(new URL("/api/health", launch.url), {
        headers: { authorization: `Bearer ${launch.token}` },
        redirect: "error", signal: AbortSignal.timeout(1200),
      }).catch(() => undefined);
      const current = await readLiveLaunchState(directory);
      if (response?.ok && current?.token === launch.token) return { origin: new URL(launch.url).origin };
    } else if (!started) {
      started = true;
      const resources = dirname(process.argv0);
      const child = spawn(process.execPath, [
        "--no-env-file", join(import.meta.dir, "../server/src/bin.ts"), "--no-open", "--state-dir", directory, ...ports,
      ], {
        detached: true, stdio: "ignore", cwd: join(import.meta.dir, "../.."),
        env: { ...process.env, PATH: resources + ":/usr/bin:/bin:/usr/sbin:/sbin", LANEHOUSE_APP_RESOURCES: resources },
      });
      child.on("error", () => {});
      child.unref();
    }
    await Bun.sleep(150);
  } while (performance.now() < deadline);
  return { error: "Lanehouse did not become ready. Check the server and try Reload or Reconnect." };
}

async function pair(directory: string, origin: string | undefined) {
  const grant = await discoverPairing(directory, { print: true });
  if (grant.origin !== origin) throw new Error("The server changed during sign-in");
  return { code: new URL(grant.address).pathname.split("/")[2] };
}

try {
  const [directory, action, ...args] = Bun.argv.slice(2);
  if (!directory) throw new Error("Missing state directory");
  await validateStateDirectory(directory);
  const result = action === "pair" ? await pair(directory, args[0]) : await locate(directory, args);
  // This stdout belongs exclusively to the Electron parent's private pipe.
  process.stdout.write(JSON.stringify(result));
} catch {
  process.stdout.write(JSON.stringify({ error: "Could not contact Lanehouse. Check its private state directory and try again." }));
}
