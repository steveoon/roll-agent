import { AsyncLocalStorage } from "node:async_hooks";
import {
  BrowserContextManager,
  BrowserElementRefStore,
  type DesktopBrowserGrant,
  DesktopBridgeAdapter,
  SessionStore,
  createDesktopBridgeThreadState,
  isDesktopBridgeError,
  type BrowserSecurityConfig,
  type DesktopBridgeThreadState,
  type NativeBrowserRuntimePort,
} from "@roll-agent/browser";
import { StructuredToolError, type DesktopBrowserHostContext } from "@roll-agent/sdk";

const MAX_DESKTOP_THREAD_SESSIONS = 256;

export interface DesktopBrowserRequestContext {
  readonly hostContext: DesktopBrowserHostContext;
  readonly instanceId: string;
  readonly scopeKey: string;
  readonly grant?: DesktopBrowserGrant;
  readonly refs: BrowserElementRefStore;
  readonly adapter: DesktopBridgeAdapter;
  readonly contextManager: BrowserContextManager;
  readonly threadState: DesktopBridgeThreadState;
}

interface StoredDesktopThreadSession {
  readonly refs: BrowserElementRefStore;
  readonly threadState: DesktopBridgeThreadState;
  readonly contextManager: BrowserContextManager;
}

const currentDesktopRequest = new AsyncLocalStorage<DesktopBrowserRequestContext | undefined>();
const desktopThreadSessions = new Map<string, StoredDesktopThreadSession>();

function requireActiveDesktopAdapter(scopeKey: string): DesktopBridgeAdapter {
  const active = currentDesktopRequest.getStore();
  if (active === undefined || active.scopeKey !== scopeKey) {
    throw new Error(`Desktop Browser request context is not active for this browser session.`);
  }
  return active.adapter;
}

/**
 * 代理运行时：把 `BrowserContextManager` 的调用始终转发到当前异步请求作用域内的
 * `DesktopBridgeAdapter`，确保每次调用使用最新的 `bridgeUrl`、`authToken`、`turnId` 与 `signal`，
 * 同时复用按 `scopeKey` 持久化的 `BrowserContextManager` 原生选页状态。
 */
function createThreadScopedRuntimeProxy(scopeKey: string): NativeBrowserRuntimePort {
  return {
    get mode() {
      return requireActiveDesktopAdapter(scopeKey).mode;
    },
    getConfig: () => requireActiveDesktopAdapter(scopeKey).getConfig(),
    start: async () => await requireActiveDesktopAdapter(scopeKey).start(),
    stop: async () => await requireActiveDesktopAdapter(scopeKey).stop(),
    disconnect: async () => await requireActiveDesktopAdapter(scopeKey).disconnect(),
    isRunning: () => requireActiveDesktopAdapter(scopeKey).isRunning(),
    isPlaywrightConnected: () => requireActiveDesktopAdapter(scopeKey).isPlaywrightConnected(),
    getBrowser: async () => await requireActiveDesktopAdapter(scopeKey).getBrowser(),
    listNativePages: async () => await requireActiveDesktopAdapter(scopeKey).listNativePages(),
    activateNativePage: async (targetId) =>
      await requireActiveDesktopAdapter(scopeKey).activateNativePage(targetId),
    openNativePage: async (url, options) =>
      await requireActiveDesktopAdapter(scopeKey).openNativePage(url, options),
    navigateNativePage: async (targetId, url, options) =>
      await requireActiveDesktopAdapter(scopeKey).navigateNativePage(targetId, url, options),
    closeNativePage: async (targetId) =>
      await requireActiveDesktopAdapter(scopeKey).closeNativePage(targetId),
    connectNativePage: async (pageOrTargetId, options) =>
      await requireActiveDesktopAdapter(scopeKey).connectNativePage(pageOrTargetId, options),
    getNativePageWindowState: async (targetId) =>
      await requireActiveDesktopAdapter(scopeKey).getNativePageWindowState(targetId),
    getBoundPrimaryTabState: () => requireActiveDesktopAdapter(scopeKey).getBoundPrimaryTabState(),
    usesPersistentProfile: () => requireActiveDesktopAdapter(scopeKey).usesPersistentProfile(),
    prefersExistingContext: () => requireActiveDesktopAdapter(scopeKey).prefersExistingContext(),
    allowsNewContext: () => requireActiveDesktopAdapter(scopeKey).allowsNewContext(),
    shouldRestoreSessionSnapshot: () =>
      requireActiveDesktopAdapter(scopeKey).shouldRestoreSessionSnapshot(),
  };
}

function getOrCreateDesktopThreadSession(scopeKey: string): StoredDesktopThreadSession {
  const existing = desktopThreadSessions.get(scopeKey);
  if (existing !== undefined) {
    // LRU touch
    desktopThreadSessions.delete(scopeKey);
    desktopThreadSessions.set(scopeKey, existing);
    return existing;
  }

  if (desktopThreadSessions.size >= MAX_DESKTOP_THREAD_SESSIONS) {
    const oldestKey = desktopThreadSessions.keys().next().value;
    if (oldestKey !== undefined) {
      desktopThreadSessions.delete(oldestKey);
    }
  }

  const threadState = createDesktopBridgeThreadState();
  const proxyRuntime = createThreadScopedRuntimeProxy(scopeKey);
  const contextManager = new BrowserContextManager(proxyRuntime, new SessionStore());
  const session: StoredDesktopThreadSession = {
    refs: new BrowserElementRefStore(),
    threadState,
    contextManager,
  };
  desktopThreadSessions.set(scopeKey, session);
  return session;
}

export function formatDesktopBrowserInstanceId(threadId: string): string {
  return `desktop:${threadId}`;
}

export function getActiveDesktopBrowserRequest(): DesktopBrowserRequestContext | undefined {
  return currentDesktopRequest.getStore();
}

export function isDesktopBrowserMode(): boolean {
  return currentDesktopRequest.getStore() !== undefined;
}

export async function runWithDesktopBrowserContext<T>(
  input: {
    readonly desktopBrowser: DesktopBrowserHostContext;
    readonly tabAccess?: "observe" | "control";
    readonly signal?: AbortSignal;
    readonly security?: BrowserSecurityConfig;
  },
  run: (active: DesktopBrowserRequestContext) => Promise<T>,
): Promise<T> {
  const { bridgeUrl, threadId, turnId, authToken } = input.desktopBrowser;
  const options = {
    bridgeUrl,
    threadId,
    authToken,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.security !== undefined ? { security: input.security } : {}),
  };
  // Only the resolved host identity can select a persistent page session.
  const adapter = new DesktopBridgeAdapter(options);
  const grant = await adapter.resolveCallGrant();
  const instance = grant?.kind === "instance" ? grant : undefined;
  const scopeKey = JSON.stringify([
    bridgeUrl,
    grant?.scopeId,
    threadId,
    instance?.instanceId,
    instance?.bindingId,
  ]);
  const session = getOrCreateDesktopThreadSession(scopeKey);
  const threadState = adapter.bindThreadState(session.threadState, input.tabAccess);

  const requestContext: DesktopBrowserRequestContext = {
    hostContext: input.desktopBrowser,
    instanceId: instance?.instanceId ?? formatDesktopBrowserInstanceId(threadId),
    scopeKey,
    refs: session.refs,
    ...(grant ? { grant } : {}),
    adapter,
    contextManager: session.contextManager,
    threadState,
  };

  return await currentDesktopRequest.run(requestContext, run, requestContext);
}

export function toStructuredDesktopBridgeError(error: unknown): StructuredToolError | undefined {
  if (!isDesktopBridgeError(error)) {
    return undefined;
  }

  return new StructuredToolError({
    code: error.code,
    message: error.message,
    details: {
      ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
      ...(error.tabId !== undefined ? { tabId: error.tabId } : {}),
      ...(error.details !== undefined ? error.details : {}),
    },
  });
}

export function resetDesktopBrowserSessionsForTests(): void {
  desktopThreadSessions.clear();
}
