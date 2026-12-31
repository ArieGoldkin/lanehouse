import { CHAT_COMMAND_PAGE_BYTES, type ChatCommandCatalog, type ChatCommandPage } from "../../../../packages/contracts/src/index.ts";

export const LOADING_COMMANDS: ChatCommandCatalog = { state: "loading", rows: [], overflow: false };
export const FAILED_COMMANDS: ChatCommandCatalog = { state: "failed", rows: [], overflow: false };

export function boundedLine(value: unknown, max: number) {
  if (typeof value !== "string") return;
  const newline = value.search(/[\r\n\u2028\u2029]/u);
  const head = newline === -1 ? value : value.slice(0, newline);
  let bytes = 0;
  let line = "";
  for (const character of head) {
    if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(character)) continue;
    bytes += Buffer.byteLength(character);
    if (bytes > max) break;
    line += character;
  }
  return line.trim() || undefined;
}

export function commandPages(
  target: Pick<ChatCommandPage, "watchId" | "agentId" | "sessionId">,
  revision: number, catalog: ChatCommandCatalog,
): ChatCommandPage[] {
  const pages: ChatCommandPage[] = [];
  const makePage = (): ChatCommandPage => ({
    type: "chat.commands", watchId: target.watchId, agentId: target.agentId, sessionId: target.sessionId,
    revision, page: pages.length, last: false, state: catalog.state, overflow: catalog.overflow,
    source: catalog.source, restartRequired: catalog.restartRequired, rows: [],
  });
  let page = makePage();
  let bytes = jsonBytes(page);
  for (const row of catalog.rows) {
    const size = jsonBytes(row);
    if (bytes + size + Number(page.rows.length > 0) > CHAT_COMMAND_PAGE_BYTES) {
      pages.push(page);
      page = makePage();
      bytes = jsonBytes(page);
    }
    bytes += size + Number(page.rows.length > 0);
    page.rows.push(row);
  }
  page.last = true;
  pages.push(page);
  return pages;
}

export function jsonBytes(value: unknown) { return Buffer.byteLength(JSON.stringify(value)); }
