import { chmodSync, closeSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUN_RUNTIME_ARGS } from "../../../../packages/bun-runtime.ts";
import { privateUmask } from "../owner.ts";

const CLI = fileURLToPath(new URL("../bin.ts", import.meta.url));

function quote(value: string) { return `'${value.replace(/'/gu, `'\\''`)}'`; }

// `<stateDir>/bin/lanehouse`: runs this checkout's CLI with the server's own Bun, so an agent needs no install step
// and no Bun on its PATH. Rewritten on every launch, so it follows a Bun upgrade or a moved checkout.
export function writeShim(binDirectory: string, bun = process.execPath, cli = CLI) {
  const path = join(binDirectory, "lanehouse");
  privateUmask(() => {
    mkdirSync(binDirectory, { recursive: true, mode: 0o700 });
    chmodSync(binDirectory, 0o700);
    const temporary = join(binDirectory, `.lanehouse-${crypto.randomUUID()}.tmp`);
    const file = openSync(temporary, "wx", 0o700);
    try {
      writeSync(file, `#!/bin/sh\nexec ${quote(bun)} ${BUN_RUNTIME_ARGS.join(" ")} ${quote(cli)} "$@"\n`);
    } finally {
      closeSync(file);
    }
    chmodSync(temporary, 0o700);
    renameSync(temporary, path);
  });
  return path;
}
