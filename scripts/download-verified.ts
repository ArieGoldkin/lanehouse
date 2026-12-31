import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";

// Downloads a file once and checks it on every use. A file that does not match is removed.
export async function downloadVerified(path: string, url: string, sha256: string, what: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (!await Bun.file(path).exists()) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not download ${what} from GitHub.`);
    await Bun.write(path, response);
  }
  // A new handle: one that was asked before the download keeps the answer "no file" and reads nothing (Bun 1.4.5).
  if (Bun.CryptoHasher.hash("sha256", await Bun.file(path).arrayBuffer(), "hex") !== sha256) {
    await rm(path, { force: true });
    throw new Error(`${what}'s archive does not match the published SHA-256.`);
  }
  return path;
}
