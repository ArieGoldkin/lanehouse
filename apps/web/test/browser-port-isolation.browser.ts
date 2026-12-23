import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../../server/src/server.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

async function assertPortIsolation() {
  const ports = await reserveTestPorts(2);
  const stateDir = await mkdtemp(join(tmpdir(), "lh-port-isolation-"));
  try {
    await writeFile(join(stateDir, "index.html"), "<title>Lanehouse fixture</title>");
    const app = await startServer({ stateDir, webRoot: stateDir, portBase: ports.range.portBase, portLimit: ports.range.portBase });
    try {
      const origin = new URL(app.url).origin;
      const grant = await fetch(new URL("/api/launch/code?print=1", origin), {
        method: "POST", headers: { authorization: `Bearer ${app.token}` },
      });
      const { code } = await grant.json();
      const redemption = await fetch(new URL("/lanehouse/session", origin), {
        method: "POST", headers: { origin, authorization: `Bearer ${code}` },
      });
      assert.equal(redemption.status, 204);
      const path = /(?:^|; )Path=([^;]+)/.exec(redemption.headers.get("set-cookie") ?? "")?.[1];
      if (!path) throw new Error("Expected an explicit cookie path");

      const requests = new Map<string, { cookie: boolean; proof: boolean }>();
      const other = Bun.serve({
        hostname: "127.0.0.1", port: ports.range.portLimit,
        fetch(request) {
          const path = new URL(request.url).pathname;
          if (path === "/external") return new Response(
            `<a href="${new URL("/lanehouse/", origin)}">Open Lanehouse</a>`,
            { headers: { "content-type": "text/html" } },
          );
          requests.set(path, {
            cookie: request.headers.has("cookie"), proof: request.headers.has("x-lanehouse-page-proof"),
          });
          return new Response("<title>Other local server</title>", { headers: { "content-type": "text/html" } });
        },
      });
      try {
        const browser = await launchHeadlessBrowser();
        if (!browser) throw new Error("A headless Chromium installation is required for this regression");
        try {
          const page = await browser.newPage();
          await page.context().addCookies([{
            name: `lanehouse_${app.port}`, value: "fixture-cookie", domain: "127.0.0.1", path,
            httpOnly: true, sameSite: "Strict",
          }]);
          await page.goto(new URL("/app/#/fixture", origin).href);
          assert.equal(new URL(page.url()).pathname, "/lanehouse/");
          assert.equal(new URL(page.url()).hash, "#/fixture");
          await page.evaluate(() => localStorage.setItem("lanehouse.page-proof", "fixture-proof"));
          await page.goto(new URL("/", other.url).href);
          assert.equal(await page.evaluate(() => localStorage.getItem("lanehouse.page-proof")), null);
          await page.evaluate(async () => {
            await fetch("/app/fixture");
            await fetch("/lanehouse/fixture");
          });
          assert.deepEqual(requests.get("/app/fixture"), { cookie: false, proof: false });
          assert.deepEqual(requests.get("/lanehouse/fixture"), { cookie: true, proof: false });

          const paired = await browser.newPage();
          try {
            const grant = await paired.request.post(new URL("/api/launch/code?print=1", origin).href, {
              headers: { authorization: `Bearer ${app.token}` },
            });
            assert.equal(grant.status(), 200);
            const { code: fresh } = await grant.json();
            const redeemed = await paired.request.post(new URL("/lanehouse/session", origin).href, {
              headers: { origin, authorization: `Bearer ${fresh}` },
            });
            assert.equal(redeemed.status(), 204);

            // A different hostname makes this cross-site, even though both fixtures are on loopback.
            const outside = `http://localhost:${other.port}/external`;
            await paired.goto(outside);
            const navigation = paired.waitForResponse(new URL("/lanehouse/", origin).href);
            await paired.getByRole("link", { name: "Open Lanehouse" }).click();
            const response = await navigation;
            assert.equal(response.status(), 200, "the issued cookie must authorize the top-level navigation");
            assert.equal(await paired.title(), "Lanehouse fixture");
          } finally { await paired.close(); }
        } finally { await browser.close(); }
      } finally { await other.stop(true); }
    } finally { await app.stop(); }
  } finally {
    ports.release();
    await rm(stateDir, { recursive: true, force: true });
  }
}

await assertPortIsolation();
console.log("PASS: loopback credential isolation and signed-in cross-site navigation");
