import type { DesktopBrowserToolCapability, Platform } from "@roll-agent/browser";

const workflowManagement = new Set([
  "browser_workflow_list",
  "browser_workflow_save_draft",
  "browser_workflow_set_status",
]);
const selfManagedRuntime = new Set([
  "browser_execute",
  "browser_operate",
  "browser_workflow_validate",
  "browser_workflow_run",
]);

/** One classification drives both static MCP discovery and per-call dispatch. */
export function browserToolRouting(name: string) {
  const expectedPlatform: Platform | undefined = name.startsWith("zhipin_")
    ? "zhipin"
    : name.startsWith("yupao_")
      ? "yupao"
      : undefined;
  const target =
    name === "browser_status" ? "status" : workflowManagement.has(name) ? "global" : "instance";
  const pageAccess =
    target !== "instance" || name === "zhipin_judge_prepared_reply"
      ? "none"
      : name === "list_pages"
        ? "inspect"
        : name === "zhipin_diagnose_browser_state"
          ? "diagnostic"
          : "control";
  const externalOnly =
    name === "browser_stop" || name === "attach_browser_session" || expectedPlatform === "yupao";
  const descriptor: DesktopBrowserToolCapability = externalOnly
    ? { supported: false }
    : {
        supported: true,
        target,
        pageAccess,
        ...(expectedPlatform === "zhipin" || name === "open_platform" || name === "select_page"
          ? { platforms: ["zhipin"] }
          : {}),
      };
  return {
    descriptor,
    target,
    pageAccess,
    expectedPlatform,
    startRuntime: pageAccess !== "none" && !selfManagedRuntime.has(name),
    serializePageOps: pageAccess === "control" && name !== "attach_browser_session",
  } as const;
}
