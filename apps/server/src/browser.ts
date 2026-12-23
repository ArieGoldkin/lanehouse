const MAC_HTTP_HANDLER = [
  'ObjC.import("AppKit");',
  'const url = $.NSURL.URLWithString("http://127.0.0.1/");',
  'const app = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(url);',
  'ObjC.unwrap($.NSBundle.bundleWithURL(app).bundleIdentifier) || "";',
].join("\n");

export async function openBrowser(fileUrl: string, platform = process.platform): Promise<boolean> {
  if (platform === "darwin") {
    const bundle = await run(["osascript", "-l", "JavaScript", "-e", MAC_HTTP_HANDLER], true);
    if (bundle && /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(bundle) &&
        await run(["open", "-b", bundle, fileUrl]) !== undefined) return true;
    return await run(["open", fileUrl]) !== undefined;
  }
  if (platform === "linux") {
    const browser = await run(["xdg-settings", "get", "default-web-browser"], true);
    if (browser && /^[A-Za-z0-9_][A-Za-z0-9_.-]*\.desktop$/.test(browser) &&
        await run(["gtk-launch", browser, fileUrl]) !== undefined) return true;
  }
  return await run(["xdg-open", fileUrl]) !== undefined;
}

async function run(args: string[], capture = false): Promise<string | undefined> {
  try {
    const child = Bun.spawn(args, {
      stdout: capture ? "pipe" : "ignore", stderr: "ignore",
      signal: capture ? AbortSignal.timeout(2000) : undefined,
    });
    const output = capture ? await new Response(child.stdout as ReadableStream).text() : "";
    if (await child.exited === 0) return output.trim();
  } catch {
    // A missing or unavailable desktop tool leaves the plain opener as a fallback.
  }
}
