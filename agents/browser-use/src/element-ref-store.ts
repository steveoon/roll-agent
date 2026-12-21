import { BrowserElementRefStore } from "@roll-agent/browser";
import { getActiveDesktopBrowserRequest } from "./desktop-browser-session.ts";

const externalRefs = new BrowserElementRefStore();

function currentRefs(): BrowserElementRefStore {
  return getActiveDesktopBrowserRequest()?.refs ?? externalRefs;
}

// Page IDs and @eN handles are local to one host binding. Keep the same lifetime as its session.
export const browserElementRefStore: Pick<
  BrowserElementRefStore,
  "saveSnapshot" | "getRef" | "getScopedRef" | "clear"
> = {
  saveSnapshot: (key, snapshot) => currentRefs().saveSnapshot(key, snapshot),
  getRef: (key, ref) => currentRefs().getRef(key, ref),
  getScopedRef: (input) => currentRefs().getScopedRef(input),
  clear: (key) => currentRefs().clear(key),
};
