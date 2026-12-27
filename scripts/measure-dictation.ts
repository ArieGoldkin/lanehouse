import { resolve } from "node:path";
import { chromium } from "../apps/web/node_modules/playwright-core/index.js";

const [input, ...links] = Bun.argv.slice(2);
if (!input || input === "--help" || links.length !== 2) {
  console.log("Usage: bun --no-env-file scripts/measure-dictation.ts <in.wav|--live> <before pairing URL> <after pairing URL>");
  process.exit(input === "--help" ? 0 : 1);
}
for (const link of links) {
  const url = URL.parse(link);
  if (url?.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    console.error("Use local Lanehouse pairing URLs.");
    process.exit(1);
  }
}
const args = input === "--live" ? [] : [
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
  "--use-file-for-fake-audio-capture=" + resolve(input) + "%noloop",
];
if (input !== "--live" && !await Bun.file(input).exists()) throw new Error("WAV fixture is missing");
const browser = await chromium.launch({ channel: "chrome", headless: false, args }).catch(() => {
  throw new Error("Could not start the timing browser.");
});
try {
  const rounds = [];
  for (const [i, url] of links.entries()) {
    const page = await browser.newPage();
    if (input === "--live") await page.context().grantPermissions(["microphone"], { origin: new URL(url).origin });
    const version = i === 0 ? "Before" : "After";
    await page.goto(url).catch(() => { throw new Error(version + " launch could not be opened"); });
    console.log(version + " · Open a chat with an empty draft. When ready, click Dictate, then the microphone again to finish.");
    await page.locator("form.conversation-composer textarea:visible").first().waitFor({ timeout: 120_000 });
    rounds.push(await page.evaluate(version => new Promise((resolve, reject) => {
      const editor = Array.from(document.querySelectorAll<HTMLTextAreaElement>("form.conversation-composer textarea"))
        .find(input => input.getClientRects().length)!;
      const form = editor.closest("form")!;
      let click = 0, listening = 0, speech = 0, first = 0, stop = 0;
      function onClick(event: MouseEvent) {
        const mic = (event.target as Element).closest('button[aria-keyshortcuts="Control+Meta+M"]');
        if (!mic) return;
        if (!click) click = performance.now();
        else if (mic.getAttribute("aria-label") === "Stop dictation") stop = performance.now();
      }
      form.addEventListener("click", onClick, true);
      const timeout = setTimeout(() => reject(new Error("The timing run did not finish")), 12 * 60_000);
      function sample(now: number) {
        const states = Array.from(form.querySelectorAll(".composer-message"), node => node.textContent ?? "");
        if (click && !listening && states.some(text => /^(Listening|Sound detected) ·/u.test(text))) listening = now;
        if (click && !speech && states.some(text => text.startsWith("Sound detected ·"))) speech = now;
        if (click && !first && (editor.value.trim() || form.querySelector(".conversation-voice-preview")?.textContent?.trim())) first = now;
        if (!stop || states.some(text => /^(Listening|Sound detected) ·|^Finishing dictation/u.test(text))) {
          requestAnimationFrame(sample);
          return;
        }
        clearTimeout(timeout);
        form.removeEventListener("click", onClick, true);
        resolve({ version, "click → listening (ms)": listening ? Math.round(listening - click) : null,
          "speech → first word (ms)": first && speech ? Math.round(first - speech) : null,
          "stop → finished (ms)": Math.round(now - stop) });
      }
      requestAnimationFrame(sample);
    }), version));
    await page.close();
  }
  console.table(rounds);
} catch {
  console.error("The timing run could not finish. Check both launches and their pairing links.");
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => { process.exitCode = 1; });
}
