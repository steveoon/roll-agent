import { getActiveDesktopBrowserRequest } from "./desktop-browser-session.ts";

/** Opaque IDs can be supplied by a different caller. Scope every lookup, including retries. */
export function browserOperationKey(id: string): string {
  const active = getActiveDesktopBrowserRequest();
  const tracking = active?.grant.kind === "instance" ? active.grant.trackingAgentId : undefined;
  return JSON.stringify([active?.scopeKey, tracking, id]);
}
