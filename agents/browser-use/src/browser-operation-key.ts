import { getActiveDesktopBrowserRequest } from "./desktop-browser-session.ts";

/** Opaque IDs can be supplied by a different caller. Scope every lookup, including retries. */
export function browserOperationKey(id: string): string {
  return JSON.stringify([getActiveDesktopBrowserRequest()?.scopeKey, id]);
}
