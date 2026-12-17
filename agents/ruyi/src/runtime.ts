import { AgentDesktopClient } from "./client.ts";
import { ObservationStore } from "./observation-store.ts";
import {
  createMacDesktopOverlay,
  createNoopOverlay,
  resolveOverlayMode,
  type DesktopOverlay,
} from "./overlay.ts";
import {
  activateMacApp,
  atomicClickMac,
  captureAndAnalyze,
  getFrontmostMacApp,
  isVisionOcrReady,
  shutdownVisionDaemon,
  windowAtPointMac,
} from "./vision.ts";

export interface DesktopRuntime {
  readonly client: AgentDesktopClient;
  readonly observations: ObservationStore;
  readonly overlay: DesktopOverlay;
  readonly capture: typeof captureAndAnalyze;
  readonly checkVisionReady: typeof isVisionOcrReady;
  readonly getFrontmostApp: typeof getFrontmostMacApp;
  readonly activateApp: typeof activateMacApp;
  readonly windowAtPoint: typeof windowAtPointMac;
  readonly atomicClick: typeof atomicClickMac;
  readonly shutdown: () => void;
  readonly platform: NodeJS.Platform;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createDesktopRuntime(overrides: Partial<DesktopRuntime> = {}): DesktopRuntime {
  const platform = overrides.platform ?? process.platform;
  const overlay =
    overrides.overlay ??
    (platform === "darwin"
      ? createMacDesktopOverlay(resolveOverlayMode(process.env, platform))
      : createNoopOverlay());

  return {
    client: overrides.client ?? new AgentDesktopClient(),
    observations: overrides.observations ?? new ObservationStore(),
    overlay,
    capture: overrides.capture ?? captureAndAnalyze,
    checkVisionReady: overrides.checkVisionReady ?? isVisionOcrReady,
    getFrontmostApp: overrides.getFrontmostApp ?? getFrontmostMacApp,
    activateApp: overrides.activateApp ?? activateMacApp,
    windowAtPoint: overrides.windowAtPoint ?? windowAtPointMac,
    atomicClick: overrides.atomicClick ?? atomicClickMac,
    shutdown: overrides.shutdown ?? shutdownVisionDaemon,
    platform,
    sleep: overrides.sleep ?? defaultSleep,
  };
}
