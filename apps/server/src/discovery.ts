import { request } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { STARTING_PROJECT_HEADER } from "../../../packages/contracts/src/index.ts";
import { version } from "../../../package.json";
import { PAIRING_REDIRECT_NAME, readLiveLaunchState, validateStateDirectory, type LaunchEndpoint } from "./state.ts";

export const LOOPBACK = "127.0.0.1";

// A live server can be busy for a second or more. A dead PID, a stale record or a refused port fails before this.
const GRANT_TIMEOUT_MS = 3_000;

type PairingOptions = { print?: boolean; projectRoot?: string; command?: "open" | "pair" };

const MISMATCH_ADVICE = {
  start: "Stop it to start this version.",
  open: "To open it, use that version's launcher, or stop it and run lanehouse.",
  pair: "To pair, use that version's launcher, or stop it and run lanehouse.",
};

export async function discoverPairing(directory: string, options?: PairingOptions) {
  const pairing = await findPairing(directory, options);
  if (!pairing) {
    throw new Error("No active Lanehouse launch in this state directory");
  }
  return pairing;
}

export async function findPairing(directory: string, options: PairingOptions = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const pairing = await verifiedPairing(directory, options);
    if (pairing) return pairing;
  }
}

async function verifiedPairing(directory: string, options: PairingOptions) {
  const launch = await discoverLaunch(directory);
  if (!launch) return;
  if (launch.version !== version) {
    throw new Error(`A Lanehouse ${launch.version} server is running; this checkout is ${version}. ` +
      MISMATCH_ADVICE[options.command ?? "start"]);
  }
  const grant = await requestPairingGrant(launch, options).catch(() => undefined);
  if (!grant) return;
  const current = await discoverLaunch(directory);
  if (current?.url === launch.url && current.token === launch.token &&
      current.pid === launch.pid && current.version === launch.version) {
    const origin = new URL(launch.url).origin;
    const address = options.print ? `${origin}/pair/${grant}/` : pathToFileURL(join(directory, grant)).href;
    return { origin, address };
  }
}

async function discoverLaunch(directory: string) {
  try {
    await validateStateDirectory(directory);
    return await readLiveLaunchState(directory);
  } catch {
    // Return the same safe diagnostic for invalid or unavailable discovery.
  }
}

function requestPairingGrant(launch: LaunchEndpoint, { print, projectRoot }: PairingOptions): Promise<string | undefined> {
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/.exec(launch.url);
  if (!match) return Promise.resolve(undefined);
  const port = Number(match[1]);
  if (port > 65535 || port === 80) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const pending = request({
      hostname: LOOPBACK, port, path: print ? "/api/launch/code?print=1" : "/api/launch/code",
      method: "POST", agent: false,
      headers: {
        authorization: `Bearer ${launch.token}`, "content-length": "0",
        ...(projectRoot && !print && { [STARTING_PROJECT_HEADER]: encodeURIComponent(projectRoot) }),
      },
      signal: AbortSignal.timeout(GRANT_TIMEOUT_MS),
    }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        resolve(undefined);
        return;
      }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > 160) response.destroy();
      });
      response.once("end", () => {
        if (print) {
          resolve(/^\{"code":"([A-Za-z0-9_-]{43})"\}$/.exec(body)?.[1]);
          return;
        }
        const result = /^\{"code":"[A-Za-z0-9_-]{43}","redirect":"([^"]+)"\}$/.exec(body);
        const redirect = result?.[1];
        resolve(redirect && PAIRING_REDIRECT_NAME.test(redirect) ? redirect : undefined);
      });
      response.once("close", () => resolve(undefined));
      response.once("error", () => resolve(undefined));
    });
    pending.once("error", () => resolve(undefined));
    pending.end();
  });
}
