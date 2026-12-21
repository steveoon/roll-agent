import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserCallRequestSchema } from "./desktop-browser.ts";

test("browser call requests distinguish missing, unsupported and supported declarations", () => {
  const request = { tool: "browser_stop", browserInstance: "A" };
  const supported = {
    tool: "zhipin_read_messages",
    browserInstance: "A",
    capability: {
      supported: true,
      target: "instance",
      pageAccess: "control",
      platforms: ["zhipin"],
    },
  };
  for (const body of [request, { ...request, capability: { supported: false } }, supported]) {
    assert.deepEqual(desktopBrowserCallRequestSchema.parse(body), body);
  }
  for (const body of [
    { ...request, unexpected: true },
    { ...request, capability: { supported: false, target: "global" } },
    { ...request, capability: { supported: true } },
    { ...supported, capability: { ...supported.capability, pageAccess: "admin" } },
    { ...supported, capability: { ...supported.capability, authToken: "unexpected" } },
  ]) {
    assert.equal(desktopBrowserCallRequestSchema.safeParse(body).success, false);
  }
});
