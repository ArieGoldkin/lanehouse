import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, FakeClock } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { command, WireClient } from "../../server/test/wire-client.ts";
import { pairingLink, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let webRoot: string;
let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-waiting-web-"));
  const build = Bun.spawn([
    process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, webRoot,
  ], { stdout: "inherit", stderr: "inherit" });
  expect(await build.exited).toBe(0);
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required");
}, 90_000);

afterAll(async () => {
  await browser?.close();
  if (webRoot) await rm(webRoot, { recursive: true, force: true });
});

async function inViewport(control: Locator, width: number) {
  const box = await control.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(844);
  expect(box!.x + box!.width).toBeLessThanOrEqual(width);
  return box!;
}

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`waiting lines at ${width} in ${theme}`, async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-waiting-")));
    const date = new Date();
    const tomorrow = new Date(date);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    tomorrow.setUTCHours(16, 20, 0, 0);
    const clock = new FakeClock(date.getTime());
    const fake = new FakeClaude();
    const ports = await reserveTestPorts();
    const context = await browser!.newContext({ viewport: { width, height: 844 }, colorScheme: theme,
      hasTouch: width === 390, reducedMotion: "reduce", timezoneId: "UTC", locale: "en-GB" });
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let peer: WireClient | undefined;
    try {
      const root = join(dir, "Handbook");
      await mkdir(root);
      server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
        commands: { claude: fake, chatClock: clock } });
      peer = new WireClient(server);
      await peer.open();
      await peer.snapshot();
      const opened = await peer.command(command("session.open", { projectRoot: root, profile: "conversation", title: "Nightly report" }));
      expect(opened.status).toBe("applied");
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      const sends: boolean[] = [];
      page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
        if (typeof payload !== "string") return;
        const frame = JSON.parse(payload);
        if (frame.op === "chat.send") sends.push(frame.args.approvals);
      }));
      const address = new URL(await pairingLink(dir));
      address.hash = "/chat/" + opened.result!.sessionId!;
      await page.goto(address.href);
      await waitForLive(page);
      await visible(page, "Write a message to start the conversation.");
      await page.clock.install({ time: date });
      const box = page.getByRole("textbox", { name: "Message", exact: true });
      await box.fill("Read the previous report.");
      await box.press("Enter");
      const query = await fake.liveQuery(0);
      const prompt = (await query.nextPrompt())!;
      expect(prompt.message.content).toBe("Read the previous report.");
      expect(sends).toEqual([true]);
      query.emit({ type: "system", subtype: "init", cwd: root, claude_code_version: "2.1.358" });
      query.echo(prompt);
      query.final("first", { type: "text", text: "The report is ready." });
      query.emit({ type: "system", subtype: "compact_boundary", uuid: crypto.randomUUID(),
        compact_metadata: { pre_tokens: 162000, post_tokens: 24000, trigger: "auto" } });
      await visible(page, "The report is ready.");
      const compact = page.locator(".chat-compaction-line");
      await compact.getByText("Conversation compacted", { exact: true }).waitFor();
      expect(await compact.innerText()).toContain("162k → 24k tokens");
      const shots = process.env.LANEHOUSE_WAITING_SHOTS;
      if (shots) await mkdir(shots, { recursive: true, mode: 0o700 });
      const capture = async (name: string) => {
        if (shots) await page.screenshot({ path: join(shots, `${name}-${width}-${theme}.png`), animations: "disabled" });
      };
      await capture("compaction");

      const retry = page.locator(".chat-retry-line");
      const announcement = page.locator("[data-retry-announcement]");
      query.emit({ type: "system", subtype: "api_retry", uuid: crypto.randomUUID(), error: "overloaded",
        attempt: 3, max_retries: 10, retry_delay_ms: 12_000, error_status: 529 });
      await retry.getByText("try 3 of 10", { exact: true }).waitFor();
      await announcement.filter({ hasText: "try 3 of 10" }).waitFor({ state: "attached" });
      await capture("retry");
      const spoken = await announcement.textContent();
      const before = await retry.textContent();
      await page.clock.fastForward(3_000);
      await page.waitForFunction((previous) => document.querySelector(".chat-retry-line")?.textContent !== previous, before);
      expect(await retry.textContent()).not.toBe(before);
      expect(await announcement.textContent()).toBe(spoken);
      expect(await announcement.getAttribute("aria-live")).toBe("polite");
      query.emit({ type: "system", subtype: "api_retry", uuid: crypto.randomUUID(), error: "rate_limit",
        attempt: 4, max_retries: 10, retry_delay_ms: 120_000, error_status: 429 });
      await retry.getByText("try 4 of 10", { exact: true }).waitFor();
      await announcement.filter({ hasText: "try 4 of 10" }).waitFor({ state: "attached" });

      const limit = page.locator(".chat-usage-limit");
      query.emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour",
        resetsAt: tomorrow.getTime() / 1000 } });
      expect(await limit.count()).toBe(0);
      query.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour",
        resetsAt: tomorrow.getTime() / 1000 } });
      await limit.getByText("Claude’s 5-hour limit is reached.", { exact: true }).waitFor();
      const day = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric",
        ...(tomorrow.getUTCFullYear() !== new Date().getUTCFullYear() && { year: "numeric" }) }).format(tomorrow);
      expect(await limit.innerText()).toContain(`It opens again on ${day} at 16:20.`);
      expect(await retry.innerText()).toContain("Trying again…");
      await capture("limit");

      await box.fill("Follow up");
      const stop = page.getByRole("button", { name: "Stop", exact: true, disabled: false });
      const button = await inViewport(stop, width);
      await inViewport(box, width);
      if (width === 390) {
        expect(button.height).toBeGreaterThanOrEqual(40);
        expect(button.width).toBeGreaterThanOrEqual(40);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await stop.press("Enter");
      await page.getByText("Stopping…", { exact: true }).first().waitFor();
      for (let i = 0; i < 30 && query.interrupts === 0; i++) await Bun.sleep(10);
      expect(query.interrupts).toBe(1);
      query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });
      await retry.waitFor({ state: "detached" });
      await limit.waitFor();
      const midnight = new Date(tomorrow);
      midnight.setUTCHours(0, 0, 0, 0);
      await page.clock.fastForward(midnight.getTime() - await page.evaluate(() => Date.now()) + 500);
      await limit.getByText("It opens again at 16:20.", { exact: true }).waitFor();
      await page.clock.fastForward(tomorrow.getTime() - await page.evaluate(() => Date.now()) + 500);
      await limit.waitFor({ state: "detached" });
    } finally {
      await context.close();
      peer?.socket.close();
      await server?.stop();
      ports.release();
      await rm(dir, { recursive: true, force: true });
    }
  }, 55_000);
}
