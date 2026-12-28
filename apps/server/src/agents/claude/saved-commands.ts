import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { is } from "valibot";
import { RootSchema, type ChatCommandCatalog } from "../../../../../packages/contracts/src/index.ts";
import { writePrivateStateFile } from "../../state.ts";
import { providerCatalog } from "./command-catalog.ts";

const FILE = "claude-commands.json";
const FOLDER_LIMIT = 16;
const FILE_BYTES = 6 * 1024 * 1024;

function readCommands(path: string): unknown {
  let file: number | undefined;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
        (info.mode & 0o7777) !== 0o600 || info.size > FILE_BYTES) return;
    const bytes = Buffer.alloc(info.size + 1);
    if (readSync(file, bytes) === info.size) return JSON.parse(bytes.subarray(0, info.size).toString("utf8"));
  } catch {
    // An unusable cache is equivalent to a folder with no saved report.
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

export class SavedCommands {
  private readonly folders = new Map<string, ChatCommandCatalog>();
  private writing?: Promise<void>;
  private dirty = false;

  constructor(private readonly directory: string) {
    const entries = readCommands(join(directory, FILE));
    if (!Array.isArray(entries)) return;
    for (const entry of entries.slice(-FOLDER_LIMIT)) {
      if (!Array.isArray(entry) || !is(RootSchema, entry[0]) || !Array.isArray(entry[1])) continue;
      const catalog = providerCatalog(entry[1]);
      if (!catalog?.rows.length) continue;
      this.folders.set(entry[0], { ...catalog, source: "saved", overflow: catalog.overflow || entry[2] === true });
    }
  }

  get(cwd: string, sameProject: (folder: string) => boolean) {
    return this.folders.get(cwd) ?? [...this.folders].findLast(([folder]) => sameProject(folder))?.[1];
  }

  record(cwd: string, catalog: ChatCommandCatalog) {
    if (!catalog.rows.length) return catalog;
    const previous = this.folders.get(cwd);
    const known = new Map(previous?.rows.map((row) => [row.name, row]));
    catalog = { ...catalog, rows: catalog.rows.map((row) => row.description || row.argumentHint ? row : known.get(row.name) ?? row) };
    if (previous && [...this.folders.keys()].at(-1) === cwd && previous.overflow === catalog.overflow &&
        JSON.stringify(previous.rows) === JSON.stringify(catalog.rows)) return catalog;
    this.folders.delete(cwd);
    this.folders.set(cwd, { ...catalog, source: "saved" });
    if (this.folders.size > FOLDER_LIMIT) this.folders.delete(this.folders.keys().next().value!);
    this.dirty = true;
    this.writing ??= this.flush();
    return catalog;
  }

  private async flush() {
    while (this.dirty) {
      this.dirty = false;
      const contents = JSON.stringify([...this.folders].map(([folder, { rows, overflow }]) => [folder, rows, overflow]));
      await writePrivateStateFile(this.directory, FILE, contents).catch(() => {});
    }
    this.writing = undefined;
  }

  close() { return this.writing; }
}
