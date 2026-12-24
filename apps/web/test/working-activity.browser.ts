import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, FakeClock } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { command, WireClient } from "../../server/test/wire-client.ts";
import { pairingLink, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

test("Peek and the Chats list track working Shell without exposing its command", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-working-browser-")));
  const ports = await reserveTestPorts();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let peer: WireClient | undefined;
  try {
    const webRoot = join(dir, "web");
    const projectRoot = join(dir, "Standalone");
    await mkdir(projectRoot);
    const build = Bun.spawn([
      process.execPath, "--no-env-file", "-e",
      "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
      new URL("../build.ts", import.meta.url).href, webRoot,
    ], { stdout: "inherit", stderr: "inherit" });
    expect(await build.exited).toBe(0);
    const fake = new FakeClaude();
    const clock = new FakeClock(Date.now() - 252_000);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, chatClock: clock } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);

    peer = new WireClient(server, true);
    const welcome = await peer.open();
    await peer.snapshot();
    const title = "Check the build";
    const { result: opened } = await peer.command(command("session.open", {
      title, projectRoot, profile: welcome.chatProfiles[0]!.id,
    }));
    const target = { sessionId: opened!.sessionId!, agentId: opened!.agentId! };
    const watchId = crypto.randomUUID();
    peer.send({ type: "chat.watch", ...target, watchId });
    let room = await peer.take("chat.view");
    while (room.state === "loading") room = await peer.take("chat.view");
    expect(room.state).toBe("ready");
    const send = command("chat.send", { effort: "default", ...target, generation: room.generation, text: "Run the build." });
    const sent = await peer.command({ ...send, serverLaunchId: welcome.serverLaunchId });
    expect(sent.status).toBe("accepted");

    const row = page.locator(`[data-chat-row="${target.sessionId}"]`);
    const rowStatus = row.locator(".row-phrase");
    await rowStatus.filter({ hasText: /^Working 4m$/ }).waitFor();
    await page.getByRole("button", { name: `Peek at ${title}` }).click();
    const peek = page.getByRole("complementary", { name: "Peek" });
    const status = peek.locator(".peek-status");
    await status.getByText(/^Working for 4m \d+s$/).waitFor();

    const query = await fake.liveQuery(0);
    query.init();
    query.echo((await query.nextPrompt())!);
    query.final("shell-run", { type: "tool_use", id: "build-shell", name: "Bash",
      input: { command: "echo PRIVATE_BROWSER_COMMAND", argument: "PRIVATE_BROWSER_INPUT" } });

    await rowStatus.filter({ hasText: /^Working 4m · Shell$/ }).waitFor();
    await status.getByText(/^Working for 4m \d+s · Shell$/).waitFor();
    const firstLabel = (await status.innerText()).trim();
    await page.waitForFunction((previous) => document.querySelector(".peek-status")?.textContent?.trim() !== previous, firstLabel);
    expect(await status.innerText()).toMatch(/^Working for 4m \d+s · Shell$/);
    expect(await rowStatus.innerText()).toBe("Working 4m · Shell");
    expect(await page.content()).not.toContain("PRIVATE_BROWSER_");

    const screenshots = fileURLToPath(new URL("../../../state/screenshots/working-row/", import.meta.url));
    await mkdir(screenshots, { recursive: true });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 880 });
        await status.getByText(/^Working for 4m \d+s · Shell$/).waitFor();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await page.screenshot({ path: join(screenshots, `peek-${width}-${colorScheme}.png`), animations: "disabled" });
      }
    }

    query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "build-shell",
      content: "PRIVATE_BROWSER_OUTPUT" }] } });
    await status.getByText(/^Working for 4m \d+s$/).waitFor();
    await rowStatus.filter({ hasText: /^Working 4m$/ }).waitFor({ state: "attached" });
    expect(await page.content()).not.toContain("PRIVATE_BROWSER_");
    query.result();
    await status.getByText("New reply", { exact: true }).waitFor();
    await rowStatus.filter({ hasText: /^New reply$/ }).waitFor({ state: "attached" });
  } finally {
    peer?.socket.close();
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 45_000);
