import { AsyncLocalStorage } from "node:async_hooks";
import {
  BrowserContextManager,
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
  readonly adapter: DesktopBridgeAdapter;
  readonly contextManager: BrowserContextManager;
  readonly threadState: DesktopBridgeThreadState;
}

interface StoredDesktopThreadSession {
  readonly threadId: string;
  readonly threadState: DesktopBridgeThreadState;
  readonly contextManager: BrowserContextManager;
}

const currentDesktopRequest = new AsyncLocalStorage<DesktopBrowserRequestContext | undefined>();
const desktopThreadSessions = new Map<string, StoredDesktopThreadSession>();

function requireActiveDesktopAdapter(threadId: string): DesktopBridgeAdapter {
  const active = currentDesktopRequest.getStore();
  if (active === undefined || active.hostContext.threadId !== threadId) {
    throw new Error(`Desktop Browser request context is not active for thread "${threadId}".`);
  }
  return active.adapter;
}

/**
 * 代理运行时：把 `BrowserContextManager` 的调用始终转发到当前异步请求作用域内的
 * `DesktopBridgeAdapter`，确保每次调用使用最新的 `bridgeUrl`、`authToken`、`turnId` 与 `signal`，
 * 同时复用按 `threadId` 持久化的 `BrowserContextManager` 原生选页状态。
 */
function createThreadScopedRuntimeProxy(threadId: string): NativeBrowserRuntimePort {
  return {
    get mode() {
      return requireActiveDesktopAdapter(threadId).mode;
    },
    getConfig: () => requireActiveDesktopAdapter(threadId).getConfig(),
    start: async () => await requireActiveDesktopAdapter(threadId).start(),
    stop: async () => await requireActiveDesktopAdapter(threadId).stop(),
    disconnect: async () => await requireActiveDesktopAdapter(threadId).disconnect(),
    isRunning: () => requireActiveDesktopAdapter(threadId).isRunning(),
    isPlaywrightConnected: () => requireActiveDesktopAdapter(threadId).isPlaywrightConnected(),
    getBrowser: async () => await requireActiveDesktopAdapter(threadId).getBrowser(),
    listNativePages: async () => await requireActiveDesktopAdapter(threadId).listNativePages(),
    activateNativePage: async (targetId) =>
      await requireActiveDesktopAdapter(threadId).activateNativePage(targetId),
    openNativePage: async (url, options) =>
      await requireActiveDesktopAdapter(threadId).openNativePage(url, options),
    navigateNativePage: async (targetId, url, options) =>
      await requireActiveDesktopAdapter(threadId).navigateNativePage(targetId, url, options),
    closeNativePage: async (targetId) =>
      await requireActiveDesktopAdapter(threadId).closeNativePage(targetId),
    connectNativePage: async (pageOrTargetId, options) =>
      await requireActiveDesktopAdapter(threadId).connectNativePage(pageOrTargetId, options),
    getNativePageWindowState: async (targetId) =>
      await requireActiveDesktopAdapter(threadId).getNativePageWindowState(targetId),
    getBoundPrimaryTabState: () => requireActiveDesktopAdapter(threadId).getBoundPrimaryTabState(),
    usesPersistentProfile: () => requireActiveDesktopAdapter(threadId).usesPersistentProfile(),
    prefersExistingContext: () => requireActiveDesktopAdapter(threadId).prefersExistingContext(),
    allowsNewContext: () => requireActiveDesktopAdapter(threadId).allowsNewContext(),
    shouldRestoreSessionSnapshot: () =>
      requireActiveDesktopAdapter(threadId).shouldRestoreSessionSnapshot(),
  };
}

function getOrCreateDesktopThreadSession(threadId: string): StoredDesktopThreadSession {
  const existing = desktopThreadSessions.get(threadId);
  if (existing !== undefined) {
    // LRU touch
    desktopThreadSessions.delete(threadId);
    desktopThreadSessions.set(threadId, existing);
    return existing;
  }

  if (desktopThreadSessions.size >= MAX_DESKTOP_THREAD_SESSIONS) {
    const oldestKey = desktopThreadSessions.keys().next().value;
    if (oldestKey !== undefined) {
      desktopThreadSessions.delete(oldestKey);
    }
  }

  const threadState = createDesktopBridgeThreadState();
  const proxyRuntime = createThreadScopedRuntimeProxy(threadId);
  const contextManager = new BrowserContextManager(proxyRuntime, new SessionStore());
  const session: StoredDesktopThreadSession = {
    threadId,
    threadState,
    contextManager,
  };
  desktopThreadSessions.set(threadId, session);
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
    readonly signal?: AbortSignal;
    readonly security?: BrowserSecurityConfig;
  },
  run: () => Promise<T>,
): Promise<T> {
  const session = getOrCreateDesktopThreadSession(input.desktopBrowser.threadId);
  const adapter = new DesktopBridgeAdapter({
    bridgeUrl: input.desktopBrowser.bridgeUrl,
    authToken: input.desktopBrowser.authToken,
    threadId: input.desktopBrowser.threadId,
    ...(input.desktopBrowser.turnId !== undefined ? { turnId: input.desktopBrowser.turnId } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.security !== undefined ? { security: input.security } : {}),
    threadState: session.threadState,
  });

  const requestContext: DesktopBrowserRequestContext = {
    hostContext: input.desktopBrowser,
    instanceId: formatDesktopBrowserInstanceId(input.desktopBrowser.threadId),
    adapter,
    contextManager: session.contextManager,
    threadState: session.threadState,
  };

  return await currentDesktopRequest.run(requestContext, run);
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
