export type AppVersion = string;

export const BROWSER_APP_PATH = "/lanehouse/";
export const BROWSER_SESSION_PATH = `${BROWSER_APP_PATH}session`;
export const BROWSER_SIGNED_OUT_PATH = `${BROWSER_APP_PATH}signed-out`;
export const BROWSER_PROOF_HEADER = "x-lanehouse-page-proof";
export const BROWSER_SESSION_USE_HEADER = "x-lanehouse-session-use";
export const BROWSER_SESSION_REFRESH_AFTER_HEADER = "x-lanehouse-session-refresh-after";
export const STARTING_PROJECT_HEADER = "x-lanehouse-project";

export interface BrowserSessionResponse {
  token: string;
  pathFallback?: true;
}

export interface HealthResponse {
  version: AppVersion;
  uptime: number;
}

export * from "./domain.ts";
export * from "./chat.ts";
export * from "./wire.ts";
export * from "./welcome.ts";
export * from "./slash-commands.ts";
export * from "./status-line.ts";
