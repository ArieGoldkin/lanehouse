import manifest from "../package.json";

const minimum = manifest.engines.bun;
const numeric = "(?:0|[1-9][0-9]*)";
const identifiers = "[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*";
const semver = new RegExp(`^${numeric}\\.${numeric}\\.${numeric}(?:-(${identifiers}))?(?:\\+${identifiers})?$`);

export class BunVersionError extends Error {}

export function requireSupportedBun() {
  const version = Bun.version;
  const match = semver.exec(version);
  if (!match || match[1]?.split(".").some((part) => /^0[0-9]+$/.test(part)) || Bun.semver.order(version, minimum) < 0) {
    throw new BunVersionError(`Lanehouse requires Bun ${minimum} or newer (found ${JSON.stringify(version)}). Run bun upgrade.`);
  }
}
