import { z } from "zod";
import type { RollConfig } from "../config/schema.ts";
import { hasUnresolvedEnvPlaceholder, inspectLlmConfigReadiness } from "../config/helpers.ts";

export const LM_STUDIO_BASE_URL = "http://127.0.0.1:1234/v1";

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export const LM_STUDIO_DISCOVERY_ERROR_CODES = {
  unconfigured: "unconfigured",
  unresolvedApiKey: "unresolved_api_key",
  invalidBaseUrl: "invalid_base_url",
  nonLoopbackUnsaved: "non_loopback_unsaved",
  unreachable: "unreachable",
  unauthorized: "unauthorized",
  httpError: "http_error",
  invalidPayload: "invalid_payload",
  duplicateInstance: "duplicate_instance",
  noLoadedInstances: "no_loaded_instances",
  selectionRequired: "selection_required",
} as const;

export type LmStudioDiscoveryErrorCode =
  (typeof LM_STUDIO_DISCOVERY_ERROR_CODES)[keyof typeof LM_STUDIO_DISCOVERY_ERROR_CODES];

export class LmStudioDiscoveryError extends Error {
  readonly code: LmStudioDiscoveryErrorCode;

  constructor(code: LmStudioDiscoveryErrorCode, message: string) {
    super(message);
    this.name = "LmStudioDiscoveryError";
    this.code = code;
  }
}

const instanceSchema = z.object({
  id: z.string().min(1),
  config: z.object({ context_length: z.number().int().positive().optional() }).optional(),
});

const directorySchema = z.object({
  models: z.array(
    z.object({ type: z.string(), loaded_instances: z.array(instanceSchema).optional() }),
  ),
});

function sanitizeLabel(value: string): string {
  return value.replace(/\p{Cc}/gu, " ").slice(0, 120);
}

/**
 * Validates and normalizes an LM Studio API base URL.
 * Accepts root server URLs copied from LM Studio's UI (e.g. `http://127.0.0.1:1234`)
 * by appending `/v1`, while rejecting non-HTTP schemes, embedded credentials, query, or hash.
 */
export function normalizeLmStudioBaseUrl(raw?: string): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) {
    return LM_STUDIO_BASE_URL;
  }
  let base: URL;
  try {
    base = new URL(trimmed);
  } catch {
    throw new LmStudioDiscoveryError(
      LM_STUDIO_DISCOVERY_ERROR_CODES.invalidBaseUrl,
      "LM Studio base-url 必须是有效的 HTTP(S) 地址（如 http://127.0.0.1:1234/v1）。",
    );
  }
  if (
    !/^https?:$/u.test(base.protocol) ||
    base.username.length > 0 ||
    base.password.length > 0 ||
    base.search.length > 0 ||
    base.hash.length > 0
  ) {
    throw new LmStudioDiscoveryError(
      LM_STUDIO_DISCOVERY_ERROR_CODES.invalidBaseUrl,
      "LM Studio base-url 必须是无内嵌凭据、无查询参数的 HTTP(S) 地址。",
    );
  }
  if (base.pathname === "" || base.pathname === "/") {
    base.pathname = "/v1";
  } else if (!/\/v1\/?$/u.test(base.pathname)) {
    throw new LmStudioDiscoveryError(
      LM_STUDIO_DISCOVERY_ERROR_CODES.invalidBaseUrl,
      "LM Studio base-url 必须指向服务根地址或以 /v1 结尾（如 http://127.0.0.1:1234/v1）。",
    );
  } else {
    base.pathname = base.pathname.replace(/\/+$/u, "");
  }
  return base.toString();
}

export function isLoopbackLmStudioBaseUrl(raw?: string): boolean {
  try {
    const normalized = normalizeLmStudioBaseUrl(raw);
    const parsed = new URL(normalized);
    return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Private to one runtime/UI probe: no filesystem cache and no model loading or JIT selection. */
export async function discoverLmStudioInstances(
  baseURL: string | undefined,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<Map<string, number | null>> {
  const normalized = normalizeLmStudioBaseUrl(baseURL);
  const token = apiKey.trim();
  if (hasUnresolvedEnvPlaceholder(token)) {
    throw new LmStudioDiscoveryError(
      LM_STUDIO_DISCOVERY_ERROR_CODES.unresolvedApiKey,
      "LM Studio 的 api-key 仍是未解析的环境变量占位符；请设置对应环境变量（或写入 ~/.roll-agent/secrets.env），若本地服务未开启鉴权可留空。",
    );
  }
  const directoryUrl = new URL(normalized);
  directoryUrl.pathname = directoryUrl.pathname.replace(/\/v1$/u, "/api/v1/models");
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
    : AbortSignal.timeout(5000);

  let response: Response;
  try {
    response = await fetchImpl(directoryUrl, {
      headers: token.length > 0 ? { Authorization: `Bearer ${token}` } : {},
      signal: requestSignal,
      redirect: "error",
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new LmStudioDiscoveryError(
      LM_STUDIO_DISCOVERY_ERROR_CODES.unreachable,
      "无法连接 LM Studio 服务；请确认 LM Studio 已启动 Local Server 且地址端口正确。",
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw new LmStudioDiscoveryError(
      LM_STUDIO_DISCOVERY_ERROR_CODES.unauthorized,
      `LM Studio 已开启鉴权（HTTP ${response.status}）：请在「API Token」中填写有效密钥或环境变量引用（如 \${LM_API_TOKEN}）。`,
    );
  }
  if (!response.ok) {
    throw new LmStudioDiscoveryError(
      LM_STUDIO_DISCOVERY_ERROR_CODES.httpError,
      `LM Studio 模型目录返回 HTTP ${response.status}；请确认服务状态及原生 /api/v1/models 接口支持。`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new LmStudioDiscoveryError(
      LM_STUDIO_DISCOVERY_ERROR_CODES.invalidPayload,
      "LM Studio 模型目录返回的不是有效 JSON。",
    );
  }
  const parsed = directorySchema.safeParse(body);
  if (!parsed.success) {
    throw new LmStudioDiscoveryError(
      LM_STUDIO_DISCOVERY_ERROR_CODES.invalidPayload,
      "LM Studio 模型目录格式不正确。",
    );
  }
  const instances = new Map<string, number | null>();
  for (const model of parsed.data.models) {
    if (model.type !== "llm") continue;
    for (const instance of model.loaded_instances ?? []) {
      if (instances.has(instance.id)) {
        throw new LmStudioDiscoveryError(
          LM_STUDIO_DISCOVERY_ERROR_CODES.duplicateInstance,
          `LM Studio 实例 ID 重复：${sanitizeLabel(instance.id)}`,
        );
      }
      instances.set(instance.id, instance.config?.context_length ?? null);
    }
  }
  return instances;
}

export interface PrepareLmStudioRuntimeOptions {
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly onInactiveWarning?: (message: string) => void;
}

export interface PreparedLmStudioRuntime {
  readonly config: RollConfig;
  readonly instances: Map<string, number | null>;
}

function stripInactiveLmStudioProvider(config: RollConfig): RollConfig {
  const { lmstudio: _unavailable, ...providers } = config.llm.providers;
  return { ...config, llm: { ...config.llm, providers } };
}

export async function prepareLmStudioRuntime(
  config: RollConfig,
  options: PrepareLmStudioRuntimeOptions | typeof fetch = {},
): Promise<PreparedLmStudioRuntime> {
  const resolvedOptions: PrepareLmStudioRuntimeOptions =
    typeof options === "function" ? { fetchImpl: options } : options;
  const fetchImpl = resolvedOptions.fetchImpl ?? fetch;
  const active = (config.runtime.provider ?? config.llm.defaultProvider) === "lmstudio";
  const provider = config.llm.providers.lmstudio;
  if (!provider && !active) {
    return { config, instances: new Map<string, number | null>() };
  }
  const ready = inspectLlmConfigReadiness(config, { provider: "lmstudio" });
  if (!provider || !ready.configured) {
    const code =
      ready.status === "unresolved-api-key"
        ? LM_STUDIO_DISCOVERY_ERROR_CODES.unresolvedApiKey
        : LM_STUDIO_DISCOVERY_ERROR_CODES.unconfigured;
    if (!active) {
      resolvedOptions.onInactiveWarning?.(ready.message);
      return {
        config: stripInactiveLmStudioProvider(config),
        instances: new Map<string, number | null>(),
      };
    }
    throw new LmStudioDiscoveryError(code, ready.message);
  }

  let normalizedBaseUrl: string;
  let instances: Map<string, number | null>;
  try {
    normalizedBaseUrl = normalizeLmStudioBaseUrl(provider.baseUrl);
    instances = await discoverLmStudioInstances(
      normalizedBaseUrl,
      provider.apiKey,
      fetchImpl,
      resolvedOptions.signal,
    );
  } catch (error) {
    if (active || resolvedOptions.signal?.aborted) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    resolvedOptions.onInactiveWarning?.(message);
    return {
      config: stripInactiveLmStudioProvider(config),
      instances: new Map<string, number | null>(),
    };
  }

  const ids = [...instances.keys()];
  let model =
    config.runtime.model ??
    (config.llm.defaultProvider === "lmstudio" ? config.llm.defaultModel : "auto");
  if (active) {
    if (ids.length === 0) {
      throw new LmStudioDiscoveryError(
        LM_STUDIO_DISCOVERY_ERROR_CODES.noLoadedInstances,
        "LM Studio 没有已加载的语言模型，请先在 LM Studio 中加载模型。",
      );
    }
    if (model === "auto" && ids.length === 1 && ids[0] !== undefined) {
      model = ids[0];
    }
    if (!instances.has(model)) {
      const available = ids.map(sanitizeLabel).join(", ");
      const message =
        model === "auto"
          ? `LM Studio 已加载多个实例，请选择具体实例（--model 或 runtime.model）：${available}`
          : `未找到已加载的 LM Studio 实例 "${sanitizeLabel(model)}"；当前已加载：${available}`;
      throw new LmStudioDiscoveryError(LM_STUDIO_DISCOVERY_ERROR_CODES.selectionRequired, message);
    }
  }

  return {
    instances,
    config: {
      ...config,
      llm: {
        ...config.llm,
        providers: {
          ...config.llm.providers,
          lmstudio: { ...provider, baseUrl: normalizedBaseUrl, models: ids },
        },
      },
      runtime: active ? { ...config.runtime, provider: "lmstudio", model } : config.runtime,
    },
  };
}

export const prepareLmStudioChat = prepareLmStudioRuntime;
