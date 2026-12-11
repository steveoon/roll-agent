import type { JsonObject } from "../types.ts";
import { deleteAtPath, getAtPath, isRecord, setAtPath } from "./config-value.ts";
import { sameConfigValue } from "./field-presentation.ts";

export const DEFAULT_LM_STUDIO_BASE_URL = "http://127.0.0.1:1234/v1";
export const LM_STUDIO_PROVIDER_PATH = ["llm", "providers", "lmstudio"] as const;
export const LM_STUDIO_API_KEY_PATH = ["llm", "providers", "lmstudio", "apiKey"] as const;
export const LM_STUDIO_BASE_URL_PATH = ["llm", "providers", "lmstudio", "baseUrl"] as const;

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function normalizeDraftLmStudioBaseUrl(raw?: unknown): string | undefined {
  if (raw === undefined) {
    return DEFAULT_LM_STUDIO_BASE_URL;
  }
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return DEFAULT_LM_STUDIO_BASE_URL;
  }
  let base: URL;
  try {
    base = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (
    !/^https?:$/u.test(base.protocol) ||
    base.username.length > 0 ||
    base.password.length > 0 ||
    base.search.length > 0 ||
    base.hash.length > 0
  ) {
    return undefined;
  }
  if (base.pathname === "" || base.pathname === "/") {
    base.pathname = "/v1";
  } else if (!/\/v1\/?$/u.test(base.pathname)) {
    return undefined;
  } else {
    base.pathname = base.pathname.replace(/\/+$/u, "");
  }
  return base.toString();
}

export function isLoopbackDraftLmStudioUrl(raw?: unknown): boolean {
  const normalized = normalizeDraftLmStudioBaseUrl(raw);
  if (normalized === undefined) return false;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(normalized).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export type LmStudioProbePlan =
  | {
      readonly canProbe: true;
      readonly request?: { readonly baseUrl?: string; readonly apiKey?: string };
    }
  | { readonly canProbe: false; readonly reason: string };

/**
 * Determines whether the configuration console can probe LM Studio instances right now:
 * - Unchanged saved entries always use the saved server connection (including LAN URLs & tokens).
 * - Unsaved or edited loopback entries (including newly entered draft API tokens or `${ENV_VAR}`)
 *   can probe immediately over CSRF-protected POST without a two-step blind save.
 * - Non-loopback LAN/remote URLs require saving changes first to prevent SSRF / credential leakage.
 */
export function inspectLmStudioProbePlan(
  draft: JsonObject,
  persisted: JsonObject,
): LmStudioProbePlan {
  const draftEntry = getAtPath(draft, LM_STUDIO_PROVIDER_PATH);
  const persistedEntry = getAtPath(persisted, LM_STUDIO_PROVIDER_PATH);

  if (persistedEntry !== undefined && sameConfigValue(draftEntry, persistedEntry)) {
    return { canProbe: true };
  }

  const draftBaseUrl = isRecord(draftEntry) ? draftEntry["baseUrl"] : undefined;
  const normalized = normalizeDraftLmStudioBaseUrl(draftBaseUrl);
  if (normalized === undefined) {
    return {
      canProbe: false,
      reason: "服务地址格式无效，请填写 HTTP(S) 服务根地址或以 /v1 结尾的地址。",
    };
  }
  if (!isLoopbackDraftLmStudioUrl(normalized)) {
    return {
      canProbe: false,
      reason: "局域网或远端地址存在未保存修改，请先点击右上角「审阅并保存」后再读取模型。",
    };
  }

  const draftApiKey = isRecord(draftEntry) ? draftEntry["apiKey"] : undefined;
  const persistedApiKey = isRecord(persistedEntry) ? persistedEntry["apiKey"] : undefined;
  const hasApiKeyChange = !sameConfigValue(draftApiKey, persistedApiKey);

  return {
    canProbe: true,
    request: {
      baseUrl: normalized,
      ...(hasApiKeyChange ? { apiKey: typeof draftApiKey === "string" ? draftApiKey : "" } : {}),
    },
  };
}

function isLmStudioActiveInDraft(draft: JsonObject): boolean {
  return (
    (getAtPath(draft, ["runtime", "provider"]) ?? getAtPath(draft, ["llm", "defaultProvider"])) ===
    "lmstudio"
  );
}

function pruneEmptyLmStudioProvider(draft: JsonObject): JsonObject {
  const entry = getAtPath(draft, LM_STUDIO_PROVIDER_PATH);
  if (!isRecord(entry)) return draft;
  const hasKeys = Object.keys(entry).length > 0;
  if (hasKeys) return draft;
  if (isLmStudioActiveInDraft(draft)) {
    return setAtPath(draft, LM_STUDIO_PROVIDER_PATH, { baseUrl: DEFAULT_LM_STUDIO_BASE_URL });
  }
  return deleteAtPath(draft, LM_STUDIO_PROVIDER_PATH);
}

export function setLmStudioBaseUrl(draft: JsonObject, rawUrl: string): JsonObject {
  if (rawUrl.trim().length === 0) {
    return pruneEmptyLmStudioProvider(deleteAtPath(draft, LM_STUDIO_BASE_URL_PATH));
  }
  return setAtPath(draft, LM_STUDIO_BASE_URL_PATH, rawUrl);
}

export function normalizeLmStudioBaseUrlInDraft(draft: JsonObject): JsonObject {
  const current = getAtPath(draft, LM_STUDIO_BASE_URL_PATH);
  if (typeof current !== "string" || current.trim().length === 0) return draft;
  const normalized = normalizeDraftLmStudioBaseUrl(current);
  return normalized !== undefined && normalized !== current
    ? setAtPath(draft, LM_STUDIO_BASE_URL_PATH, normalized)
    : draft;
}

export function setLmStudioApiKey(draft: JsonObject, nextValue: string | undefined): JsonObject {
  if (nextValue === undefined || nextValue.length === 0) {
    return pruneEmptyLmStudioProvider(deleteAtPath(draft, LM_STUDIO_API_KEY_PATH));
  }
  let next = draft;
  if (getAtPath(next, LM_STUDIO_BASE_URL_PATH) === undefined) {
    next = setAtPath(next, LM_STUDIO_BASE_URL_PATH, DEFAULT_LM_STUDIO_BASE_URL);
  }
  return setAtPath(next, LM_STUDIO_API_KEY_PATH, nextValue);
}

/**
 * Only change the runtime chat selection; preserve existing credentials and cloud defaults.
 * Unauthenticated local servers work out of the box without injecting an unresolved placeholder.
 */
export function selectLmStudioChat(draft: JsonObject, model: string): JsonObject {
  const existing = getAtPath(draft, LM_STUDIO_PROVIDER_PATH);
  let connected = draft;
  if (existing === undefined) {
    connected = setAtPath(draft, LM_STUDIO_PROVIDER_PATH, { baseUrl: DEFAULT_LM_STUDIO_BASE_URL });
  } else if (isRecord(existing)) {
    const normalized = normalizeDraftLmStudioBaseUrl(existing["baseUrl"]);
    if (normalized !== undefined && existing["baseUrl"] !== normalized) {
      connected = setAtPath(draft, LM_STUDIO_BASE_URL_PATH, normalized);
    }
  }
  const withoutAccount = deleteAtPath(connected, ["runtime", "chatgptAccountId"]);
  return setAtPath(
    setAtPath(withoutAccount, ["runtime", "provider"], "lmstudio"),
    ["runtime", "model"],
    model,
  );
}

export function clearLmStudioChatSelection(draft: JsonObject): JsonObject {
  if (getAtPath(draft, ["runtime", "provider"]) !== "lmstudio") {
    return draft;
  }
  return deleteAtPath(deleteAtPath(draft, ["runtime", "model"]), ["runtime", "provider"]);
}
