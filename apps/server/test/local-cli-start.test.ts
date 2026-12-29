import { expect, test } from "bun:test";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stopHolder } from "../src/holder-stop.ts";
import { acquireOwnerLock } from "../src/owner.ts";
import { readLiveLaunchState } from "../src/state.ts";
import { repository, withCli, withUnrelatedLaunch, writeReapedLaunch, type Cli } from "./local-cli-fixture.ts";
import { reserveWebBuild } from "./ports.ts";

async function expectFreshOwner({ cli, stateDir }: Cli, expectedPort: number, inspect?: (url: string) => Promise<void>) {
  const releaseBuild = await reserveWebBuild(repository);
  const child = cli(["--state-dir", stateDir], AbortSignal.timeout(25_000));
  const stderr = new Response(child.stderr).text();
  try {
    for (let attempt = 0; attempt < 500 && child.exitCode === null; attempt++) {
      const launch = await readLiveLaunchState(stateDir);
      if (launch?.pid === child.pid) {
        expect(new URL(launch.url).port).toBe(String(expectedPort));
        await inspect?.(launch.url);
        return;
      }
      await Bun.sleep(40);
    }
    child.kill();
    throw new Error(`Fresh Lanehouse owner did not publish its launch: ${await stderr}`);
  } finally {
    child.kill();
    await child.exited;
    try {
      await stopHolder(stateDir);
    } finally {
      releaseBuild();
    }
  }
}

// The real holder needs macOS. The Linux CI allowlist runs local-cli.test.ts.
test("an app launch through main saves the login PATH in its selected state directory", async () => {
  await withCli(async (fixture) => {
    const shell = join(fixture.root, "login-shell");
    const entry = join(fixture.root, "app.ts");
    const mainModule = new URL("../src/bin.ts", import.meta.url).href;
    await writeFile(shell, '#!/bin/sh\nexport PATH=/fixture/bin:/bin\nexec /bin/sh -c "$2"\n', { mode: 0o700 });
    await writeFile(entry, `import { main } from ${JSON.stringify(mainModule)};\nawait main({ shell: ${JSON.stringify(shell)} });\n`);
    const { range } = fixture;
    const cli: Cli["cli"] = (args, signal) => Bun.spawn([process.execPath, "--no-env-file", entry, "--no-open",
      "--port-base", String(range.portBase), "--port-limit", String(range.portLimit), ...args], {
      cwd: fixture.project, env: { PATH: "/bin", HOME: fixture.root, LANEHOUSE_APP_RESOURCES: "/app/resources" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", signal,
    });
    await expectFreshOwner({ ...fixture, cli }, range.portBase, async () => {
      expect(JSON.parse(await readFile(join(fixture.stateDir, "login-path.json"), "utf8"))).toBe("/fixture/bin:/bin");
    });
  });
}, 35_000);

test("the real checkout launcher writes its private marker when the store opens", async () => {
  await withCli(async (fixture) => {
    const marker = join(fixture.root, "database-opened");
    const { range, stateDir } = fixture;
    const cli: Cli["cli"] = (args, signal) => Bun.spawn([process.execPath, "--no-env-file", join(repository, "bin/lanehouse"),
      "--no-open", "--port-base", String(range.portBase), "--port-limit", String(range.portLimit), ...args], {
      cwd: fixture.project, env: { PATH: fixture.root, HOME: fixture.root, LANEHOUSE_UPDATE_DB_MARKER: marker },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", signal,
    });
    await expectFreshOwner({ ...fixture, cli }, range.portBase, async () => {
      expect((await stat(marker)).mode & 0o777).toBe(0o600);
      expect(await readFile(marker, "utf8")).toBe("");
      expect((await stat(join(stateDir, "lanehouse.sqlite"))).isFile()).toBe(true);
    });
  });
}, 35_000);

test("bare Lanehouse ignores an unrelated PID and starts on a free port", async () => {
  await withCli(async (fixture) => {
    await withUnrelatedLaunch(fixture, () => expectFreshOwner(fixture, fixture.range.portLimit));
  }, 2);
}, 35_000);

test("bare Lanehouse starts a fresh owner after a reaped PID", async () => {
  await withCli(async (fixture) => {
    await writeReapedLaunch(fixture);
    acquireOwnerLock(fixture.stateDir)();
    await expectFreshOwner(fixture, fixture.range.portBase);
  });
}, 35_000);

test.each(["everyday", "preview"] as const)("the %s state directory selects its sign-in instructions", async (kind) => {
  await withCli(async (fixture) => {
    const stateDir = kind === "everyday" ? join(fixture.root, ".lanehouse") : fixture.stateDir;
    await expectFreshOwner({ ...fixture, stateDir }, fixture.range.portBase, async (url) => {
      const response = await fetch(new URL("/lanehouse/", url));
      expect(response.status).toBe(401);
      const html = await response.text();
      if (kind === "everyday") {
        expect(html).toContain('<code id="open-command">lanehouse open</code>');
        expect(html).not.toContain("This Lanehouse was started for testing.");
      } else {
        expect(html).toContain("This Lanehouse was started for testing. Ask whoever started it to open it for you, or run its start command with open.");
        expect(html).not.toContain("lanehouse open");
      }
    });
  });
}, 35_000);
