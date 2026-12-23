import { createHash } from "node:crypto";
import type { CliCompatibilityNotice } from "../../../../../packages/contracts/src/index.ts";

const APPROVAL_FINDINGS = 8;

type Version = {
  value?: string;
  startup: Map<string, CliCompatibilityNotice>;
  approvals: Map<string, CliCompatibilityNotice>;
};
export type CompatibilityStart = { version: Version };
export type UnknownApprovalName = { source: "input" | "metadata"; name: string };

export function compatibilityNotice(identity: string, message: string): CliCompatibilityNotice {
  return { id: createHash("sha256").update(identity).digest("base64url"), message };
}

export class ClaudeCompatibility {
  private latest?: CompatibilityStart;

  start(rawVersion: unknown): CompatibilityStart {
    const match = typeof rawVersion === "string" && rawVersion.length <= 64
      ? /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.exec(rawVersion) : undefined;
    const value = match?.[0] === rawVersion ? match?.[0] : undefined;
    const prior = this.latest?.version;
    const version = prior && prior.value === value ? prior : { value, startup: new Map(), approvals: new Map() };
    const start = this.latest = { version };
    if (!value) version.startup.set("version", compatibilityNotice("claude:version", "Claude Code did not report a readable version."));
    return start;
  }

  catalog(start: CompatibilityStart | undefined, kind: "model" | "command", available: boolean) {
    if (!start || start !== this.latest) return;
    const { version } = start;
    if (available) version.startup.delete(kind);
    else version.startup.set(kind, this.notice(version, kind, this.label(version) + " did not send its " + kind + " list."));
  }

  unknownField(start: CompatibilityStart, field?: UnknownApprovalName) {
    if (start.version !== this.latest?.version) return;
    const { version } = start;
    const key = field ? field.source + ":" + field.name : "unreadable";
    if (version.approvals.has(key)) return;
    if (version.approvals.size === APPROVAL_FINDINGS) version.approvals.delete(version.approvals.keys().next().value!);
    const what = field?.source === "input" ? "tool option" : "request metadata field";
    const message = field
      ? this.label(version) + " sent an unknown " + what + " named " + (field.name || '""') + "."
      : this.label(version) + " sent an approval field Lanehouse could not show.";
    version.approvals.set(key, this.notice(version, key, message));
  }

  notices() {
    const version = this.latest?.version;
    return version ? [...version.approvals.values(), ...version.startup.values()] : [];
  }

  private notice(version: Version, key: string, message: string) {
    return compatibilityNotice("claude:" + (version.value ?? "unknown") + ":" + key, message);
  }

  private label(version: Version) {
    return version.value ? "Claude Code " + version.value : "Claude Code";
  }
}
