import * as z from "zod/v4";

/** Every Desktop Bridge call uses a short-lived, host-issued capability. */
export const DESKTOP_BROWSER_CALLS_PATH = "/v1/browser-calls";
export const DESKTOP_BROWSER_CALL_TOKEN_PREFIX = "roll-call-v1.";
export const desktopBrowserCallTokenSchema = z
  .string()
  .startsWith(DESKTOP_BROWSER_CALL_TOKEN_PREFIX)
  .min(DESKTOP_BROWSER_CALL_TOKEN_PREFIX.length + 1)
  .regex(/^[A-Za-z0-9._~+/-]+=*$/);

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function isValidDesktopBrowserBridgeUrl(rawUrl: string): boolean {
  try {
    // Endpoints are appended to the base path. Reject even empty query/hash delimiters
    // (URL.search/hash alone would hide those), userinfo and ambiguous backslashes.
    if (!/^https?:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/i.test(rawUrl)) return false;
    return isLoopbackHostname(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

/** Static tool declaration from MCP discovery. It does not confer authority over any page. */
export const DESKTOP_BROWSER_CAPABILITY_META_KEY = "roll/desktopBrowserCapability";
export const desktopBrowserToolCapabilitySchema = z.discriminatedUnion("supported", [
  z.strictObject({ supported: z.literal(false) }),
  z.strictObject({
    supported: z.literal(true),
    target: z.enum(["status", "global", "instance"]),
    pageAccess: z.enum(["none", "inspect", "control", "diagnostic"]),
    platforms: z.array(z.literal("zhipin")).optional(),
  }),
]);
export type DesktopBrowserToolCapability = z.infer<typeof desktopBrowserToolCapabilitySchema>;

const selector = z.string().trim().min(1);
export const desktopBrowserCallPhaseSchema = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const desktopBrowserCallRequestSchema = z.strictObject({
  tool: selector,
  /** Missing or unsupported declarations cannot authorize an embedded call. */
  capability: desktopBrowserToolCapabilitySchema.optional(),
  browserInstance: selector.optional(),
  pageId: selector.optional(),
  platform: selector.optional(),
  phase: desktopBrowserCallPhaseSchema.optional(),
});
export type DesktopBrowserCallRequest = z.infer<typeof desktopBrowserCallRequestSchema>;

export const desktopBrowserCallResponseSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("external") }),
  z.strictObject({
    mode: z.literal("embedded"),
    authToken: desktopBrowserCallTokenSchema,
  }),
]);
export type DesktopBrowserCallResponse = z.infer<typeof desktopBrowserCallResponseSchema>;

// Only this projection may be returned to a tool caller. Drop host-local messages and details.
export const desktopBrowserCallErrorSchema = z.object({
  error: z.object({
    code: z.enum([
      "needs_input",
      "browser_instance_not_found",
      "PAGE_BUSY",
      "TAB_REVOKED",
      "BOUND_PRIMARY_TAB_CLOSED",
      "FORBIDDEN",
    ]),
  }),
});
export type DesktopBrowserCallError = z.infer<typeof desktopBrowserCallErrorSchema>;
