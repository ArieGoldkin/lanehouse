import { BROWSER_APP_PATH } from "@lanehouse/contracts";

// Home. On a phone the list of projects and chats has its own address; on a wide screen that address shows Home beside it.
export const sessionsRoute = "#/";
export const listRoute = "#/chats";

export function routeHref(hash: string) {
  return BROWSER_APP_PATH + hash;
}

export function terminalRoute(id: string) {
  return `#/terminal/${id}`;
}

export function terminalIdFromHash(hash: string) {
  return /^#\/terminal\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i.exec(hash)?.[1]?.toLowerCase();
}

const chatLocation = /^#\/(chat|project)\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i;

export const chatRoute = (id: string) => `#/chat/${id}`;
export const projectRoute = (id: string) => `#/project/${id}`;

export function chatsRoute(hash: string) {
  if (hash === listRoute) return { kind: "list", id: undefined } as const;
  const legacy = terminalIdFromHash(hash);
  if (legacy) return { kind: "terminal", id: legacy } as const;
  const match = chatLocation.exec(hash);
  if (match?.[1] && match[2]) {
    return { kind: match[1].toLowerCase() === "chat" ? "chat" : "project", id: match[2].toLowerCase() } as const;
  }
  return { kind: hash && hash !== sessionsRoute && hash !== "#/welcome" ? "missing" : "home", id: undefined } as const;
}
