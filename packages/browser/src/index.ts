// Playwright re-exports（避免 agent 直接依赖 playwright-core）
export type { Page, BrowserContext, Browser } from "playwright-core";

// Types
export {
  PLATFORMS,
  PlatformSchema,
  BROWSER_CHANNELS,
  BROWSER_RUNTIME_MODES,
  BROWSER_STATUS_MODES,
  BROWSER_ACTION_POLICIES,
  BROWSER_FOREGROUND_POLICIES,
  BrowserActionPolicySchema,
  BrowserForegroundPolicySchema,
  BrowserWindowBoundsSchema,
  BrowserProfileColorSchema,
  BrowserActionApprovalSchema,
  BrowserChannelSchema,
  BrowserPageInfoSchema,
  BrowserLoginStateSourceSchema,
  BrowserRuntimeModeSchema,
  BrowserStatusModeSchema,
  BrowserRuntimeConfigSchema,
  BrowserSecurityConfigSchema,
  BrowserSessionInfoSchema,
  BrowserInstanceStatusSchema,
  BrowserInstanceTrackingSourceSchema,
  BrowserStatusSchema,
  BrowserAxNodeSchema,
  BrowserAxPropertyValueSchema,
  BrowserAxSnapshotSchema,
  BrowserElementRefHandleSchema,
  BrowserElementRefSchema,
  PageSnapshotSchema,
  WaitOptionsSchema,
} from "./types/index.ts";
export type {
  Platform,
  BrowserActionPolicy,
  BrowserForegroundPolicy,
  BrowserWindowBounds,
  BrowserProfileColor,
  BrowserActionApproval,
  BrowserChannel,
  BrowserPageInfo,
  BrowserLoginStateSource,
  BrowserRuntimeMode,
  BrowserStatusMode,
  BrowserRuntimeConfig,
  BrowserSecurityConfig,
  BrowserSessionInfo,
  BrowserInstanceStatus,
  BrowserInstanceTrackingSource,
  BrowserStatus,
  BrowserAxNode,
  BrowserAxPropertyValue,
  BrowserAxSnapshot,
  BrowserElementRef,
  BrowserElementRefHandle,
  PageSnapshot,
  WaitOptions,
} from "./types/index.ts";

// Runtime
export {
  DESKTOP_BROWSER_CAPABILITY_META_KEY,
  type DesktopBrowserToolCapability,
  type DesktopBrowserGrant,
} from "@roll-agent/protocol";
export { BrowserRuntime } from "./runtime/browser-runtime.ts";
export {
  DesktopBridgeAdapter,
  createDesktopBridgeThreadState,
} from "./runtime/desktop-bridge-adapter.ts";
export type {
  BrowserBoundPrimaryTabState,
  CreateDesktopBridgeWebSocket,
  DesktopBridgeAdapterOptions,
  DesktopBridgeHealthProbe,
  DesktopBridgeThreadState,
  FetchDesktopBridge,
  NativeBrowserRuntimeConnectOptions,
  NativeBrowserRuntimePort,
} from "./runtime/desktop-bridge-adapter.ts";
export {
  DESKTOP_BRIDGE_ERROR_CODES,
  DESKTOP_BRIDGE_INTERRUPT_EVENT_METHODS,
  DESKTOP_BRIDGE_TERMINAL_INTERRUPT_CODES,
  DesktopBridgeError,
  createDesktopBridgeHttpError,
  isDesktopBridgeError,
  isDesktopBridgeErrorCode,
  parseDesktopBridgeErrorPayload,
} from "./runtime/desktop-bridge-error.ts";
export type {
  DesktopBridgeErrorCode,
  DesktopBridgeErrorOptions,
} from "./runtime/desktop-bridge-error.ts";
export {
  AuthenticatedWebSocket,
  createAuthenticatedWebSocket,
} from "./runtime/authenticated-websocket.ts";
export type {
  AuthenticatedWebSocketOptions,
  NativeCdpCloseEvent,
  NativeCdpErrorEvent,
  NativeCdpTransport,
  NativeCdpTransportMessageEvent,
} from "./runtime/authenticated-websocket.ts";
export {
  probeBrowserRuntimeCdpHealth,
  resolveBrowserRuntimeCdpEndpoint,
} from "./runtime/cdp-health.ts";
export type { BrowserCdpHealth, FetchCdpHealth } from "./runtime/cdp-health.ts";
export { NativeCdpController } from "./runtime/native-cdp-controller.ts";
export type {
  NativeCdpCaptureScreenshotOptions,
  NativeCdpControllerOptions,
  NativeCdpCreateIsolatedWorldOptions,
  NativeCdpDescribeNodeOptions,
  NativeCdpDomNode,
  NativeCdpEvaluateOptions,
  NativeCdpBoxModel,
  NativeCdpFrame,
  NativeCdpFrameTree,
  NativeCdpGetBoxModelOptions,
  NativeCdpGetDocumentOptions,
  NativeCdpGetFullAxTreeOptions,
  NativeCdpKeyEventInput,
  NativeCdpMouseEventInput,
  NativeCdpNavigateResult,
  NativeCdpQuerySelectorAllOptions,
  NativeCdpScreenshotClip,
  NativeCdpScrollIntoViewOptions,
  NativeCdpSettableWindowState,
  NativeCdpWindowBounds,
  NativeCdpWindowState,
} from "./runtime/native-cdp-controller.ts";
export { NativeCdpLocator } from "./runtime/native-cdp-locator.ts";
export type {
  NativeCdpLocatorClickResult,
  NativeCdpLocatorClickOptions,
  NativeCdpLocatorOptions,
  NativeCdpLocatorTarget,
  NativeCdpLocatorWaitOptions,
  NativeCdpRect,
} from "./runtime/native-cdp-locator.ts";
export type {
  BrowserInspectablePage,
  NativeCdpPageClientPort,
} from "./runtime/native-cdp-page-client.ts";
export { BrowserContextManager } from "./runtime/context-manager.ts";
export {
  BrowserActionPolicyError,
  assertBrowserActionPreflight,
  isBrowserActionPolicyError,
  isUrlAllowedByDomainAllowlist,
  preflightBrowserAction,
  truncateTextToUtf8Bytes,
} from "./runtime/security.ts";
export type {
  BrowserActionLogHandler,
  BrowserActionApprovalValidationInput,
  BrowserActionApprovalValidator,
  BrowserActionPolicyOptions,
  BrowserActionPreflightDetails,
  BrowserActionPreflightInput,
  BrowserActionPreflightResult,
  BrowserSecurityErrorPayload,
  BrowserSecurityFailureCode,
  TextTruncationResult,
} from "./runtime/security.ts";
export { createBrowserAxSnapshot, isBrowserElementRefHandle } from "./runtime/ax-snapshot.ts";
export { BROWSER_DOM_ACTION_KINDS } from "./runtime/ax-snapshot.ts";
export type {
  BrowserAxSnapshotOptions,
  BrowserDomActionHint,
  BrowserDomActionKind,
} from "./runtime/ax-snapshot.ts";
export { BrowserElementRefStore, clickElementRef, typeElementRef } from "./runtime/element-ref.ts";
export {
  enrichBrowserSnapshot,
  readBrowserDocumentIdentity,
  resolveBrowserSnapshotScope,
} from "./runtime/snapshot-context.ts";
export {
  BROWSER_SCRIPT_CAPABILITIES,
  BrowserScriptCapabilitySchema,
  BrowserScriptLocatorSchema,
  BrowserScriptConditionSchema,
  BrowserChooseOptionsSchema,
  BrowserScriptOriginSchema,
  BrowserExecuteInputSchema,
  BrowserExecuteResultSchema,
  BrowserScriptError,
  normalizeBrowserOrigin,
} from "./exploration/contracts.ts";
export { executeBrowserProgram } from "./exploration/execution.ts";
export { DOM_CHOICE_UTILS } from "./runtime/dom-choice-structure.ts";
export { assertFramePointUnoccluded } from "./exploration/frame-occlusion.ts";
export type { ControlInspection } from "./exploration/control-inspector.ts";
export type { BrowserProgramDriver } from "./exploration/execution.ts";
export { runBrowserScript, compileBrowserScript } from "./exploration/script-runner.ts";
export type { BrowserScriptResult, BrowserScriptOptions } from "./exploration/script-runner.ts";
export { BrowserScriptPageDriver } from "./exploration/native-driver.ts";
export type {
  BrowserScriptCapability,
  BrowserScriptLocator,
  BrowserScriptCondition,
  BrowserExecuteInput,
  BrowserExecuteResult,
} from "./exploration/contracts.ts";
export type {
  BrowserElementRefActionResult,
  BrowserElementRefClickDispatcher,
  BrowserElementRefClickOptions,
  BrowserElementRefResolveStrategy,
  BrowserElementRefTarget,
  BrowserElementRefTypeOptions,
} from "./runtime/element-ref.ts";

// Session
export { SessionStore } from "./session/session-store.ts";
export { captureLocalStorage, installLocalStorageSnapshot } from "./session/session-state.ts";

// Page actions
export {
  snapshot,
  clickElement,
  typeText,
  navigateTo,
  waitForSelector,
} from "./page/page-actions.ts";

// Wait strategies
export {
  waitForNetworkIdle,
  waitForSelectorVisible,
  waitForCondition,
} from "./page/wait-strategies.ts";
