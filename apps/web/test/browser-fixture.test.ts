import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pairingLink, withoutSecrets } from "./browser-fixture.ts";

test("pairingLink says why the CLI failed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-no-server-"));
  try {
    await expect(pairingLink(dir)).rejects.toThrow(/^lanehouse open --print failed: .*Lanehouse/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the CLI's error is shown with every link and token left out", () => {
  const token = "aB3_-".repeat(9).slice(0, 43);
  expect(withoutSecrets(`Refused http://127.0.0.1:47240/pair/${token}/ for\n token=${token} in /tmp/lanehouse-state-x1\n`))
    .toBe("Refused [link] for\n token=[token] in /tmp/lanehouse-state-x1");
});
