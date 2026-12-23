import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../../../package.json";

const minimum = manifest.engines.bun;
const newer = minimum.replace(/^\d+/, (major) => String(Number(major) + 1));
const launcher = fileURLToPath(new URL("../../../bin/lanehouse", import.meta.url));
const holder = fileURLToPath(new URL("../../holder/src/bin.ts", import.meta.url));

function launchAs(version: string, entry: string, args: string[]) {
  const directory = mkdtempSync(join(tmpdir(), "lanehouse-bun-version-"));
  try {
    const result = Bun.spawnSync([
      process.execPath, "--no-env-file", "--define", `Bun.version:${JSON.stringify(version)}`, entry,
      ...args, "--state-dir", join(directory, "unused"),
    ]);
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function refusal(version: string) {
  return {
    code: 1,
    stdout: "",
    stderr: `Lanehouse requires Bun ${minimum} or newer (found ${JSON.stringify(version)}). Run bun upgrade.\n`,
  };
}

test.each(["1.3.14", `${minimum}-canary.1`, `${minimum}oops`])("lanehouse open refuses Bun %s", (version) => {
  expect(launchAs(version, launcher, ["open"])).toEqual(refusal(version));
});

test.each([minimum, newer, `${newer}-canary.1`])("lanehouse accepts Bun %s without a warning", (version) => {
  expect(launchAs(version, launcher, ["holder-stop"])).toEqual({
    code: 0, stdout: "No Lanehouse holder is running for this state directory.\n", stderr: "",
  });
});

test("the direct holder entry also refuses old Bun", () => {
  expect(launchAs("1.3.14", holder, [])).toEqual(refusal("1.3.14"));
});
