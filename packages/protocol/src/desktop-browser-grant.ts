import * as z from "zod/v4";
import { DESKTOP_BROWSER_CALLS_PATH, desktopBrowserCallPhaseSchema } from "./desktop-browser.ts";

export const DESKTOP_BROWSER_GRANT_PATH = `${DESKTOP_BROWSER_CALLS_PATH}/current`;
const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const common = {
  tool: id,
  // Opaque namespace for this host, data source and Runtime generation. Never a credential.
  scopeId: id,
};
export const desktopBrowserVisibleInstanceSchema = z.strictObject({
  id,
  displayName: id.optional(),
  platform: z.literal("zhipin").optional(),
  busy: z.boolean().optional(),
  loginRequired: z.boolean().optional(),
  availableTabsCount: z.number().int().nonnegative().optional(),
});

/** Only the host resolves defaults, aliases, permissions and the actual resource to serialize. */
export const desktopBrowserGrantSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      ...common,
      kind: z.literal("status"),
      instances: z.array(desktopBrowserVisibleInstanceSchema),
      defaultInstanceId: id.optional(),
      primaryInstanceId: id.optional(),
    })
    .refine(({ instances, defaultInstanceId, primaryInstanceId }) => {
      const visible = new Set(instances.map((instance) => instance.id));
      return (
        visible.size === instances.length &&
        (defaultInstanceId === undefined || visible.has(defaultInstanceId)) &&
        (primaryInstanceId === undefined || visible.has(primaryInstanceId))
      );
    }),
  z.strictObject({ ...common, kind: z.literal("global") }),
  z.strictObject({
    ...common,
    kind: z.literal("instance"),
    // Echo of the approved input (including an alias), separate from the canonical instance.
    browserInstance: id.optional(),
    instanceId: id,
    resourceId: id,
    bindingId: id,
    // Host-resolved event attribution. Never a model argument or visible instance property.
    trackingAgentId: id.max(50).optional(),
    pageId: id.optional(),
    phase: desktopBrowserCallPhaseSchema.optional(),
    platform: z.literal("zhipin").optional(),
    allowInitialNavigation: z.boolean().optional(),
  }),
]);
export type DesktopBrowserGrant = z.infer<typeof desktopBrowserGrantSchema>;
