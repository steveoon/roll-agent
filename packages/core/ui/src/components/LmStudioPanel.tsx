import { useCallback, useEffect, useRef, useState } from "react";
import type { RollUiApi } from "../api.ts";
import { resolveConfigSecretPresentation } from "../lib/config-secret.ts";
import {
  DEFAULT_LM_STUDIO_BASE_URL,
  LM_STUDIO_API_KEY_PATH,
  normalizeDraftLmStudioBaseUrl,
  type LmStudioProbePlan,
} from "../lib/lmstudio-selection.ts";
import { useRestorableSecretInput } from "../lib/restorable-secret.ts";

type Instances = Awaited<ReturnType<RollUiApi["listLocalInstances"]>>;

export interface LmStudioPanelProps {
  readonly api: Pick<RollUiApi, "listLocalInstances">;
  readonly revision: string;
  readonly active: boolean;
  readonly globalDefaultProvider?: string | undefined;
  readonly baseUrlValue: string | undefined;
  readonly apiKeyValue: unknown;
  readonly configuredSecretPathKeys: ReadonlySet<string>;
  readonly probePlan: LmStudioProbePlan;
  readonly model: string | undefined;
  readonly onBaseUrlChange: (value: string) => void;
  readonly onBaseUrlBlur: () => void;
  readonly onApiKeyChange: (value: string | undefined) => void;
  readonly onSelectModel: (model: string | undefined) => void;
}

const DEFAULT_TOKEN_ENV_REF = "$" + "{LM_API_TOKEN}";

export function LmStudioPanel({
  api,
  revision,
  active,
  globalDefaultProvider,
  baseUrlValue,
  apiKeyValue,
  configuredSecretPathKeys,
  probePlan,
  model,
  onBaseUrlChange,
  onBaseUrlBlur,
  onApiKeyChange,
  onSelectModel,
}: LmStudioPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [instances, setInstances] = useState<Instances>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const isOpen = active || expanded;

  const secretPresentation = resolveConfigSecretPresentation(
    true,
    LM_STUDIO_API_KEY_PATH,
    configuredSecretPathKeys,
    apiKeyValue,
  );
  const configuredSecret = secretPresentation.configured;
  const apiKeyPresent = apiKeyValue !== undefined;
  const resolveSecretInput = useRestorableSecretInput(configuredSecret, apiKeyPresent);
  const rawApiKeyText = !configuredSecret && typeof apiKeyValue === "string" ? apiKeyValue : "";
  const isEnvRef = rawApiKeyText.trim().startsWith("${");

  const effectiveBaseUrl =
    normalizeDraftLmStudioBaseUrl(baseUrlValue) ?? (baseUrlValue ?? "").trim();
  const connectionKey = `${effectiveBaseUrl}\0${typeof apiKeyValue === "string" ? apiKeyValue : ""}`;

  const probePlanRef = useRef(probePlan);
  probePlanRef.current = probePlan;
  const requestSeqRef = useRef(0);
  const pendingAutoProbeRef = useRef(false);
  const prevConnectionKeyRef = useRef(connectionKey);

  const refresh = useCallback(
    async (plan: LmStudioProbePlan = probePlanRef.current) => {
      if (!plan.canProbe) return;
      const seq = ++requestSeqRef.current;
      setBusy(true);
      setError(undefined);
      try {
        const loaded = await api.listLocalInstances(plan.request);
        if (seq !== requestSeqRef.current) return;
        setInstances(loaded);
      } catch (reason) {
        if (seq !== requestSeqRef.current) return;
        setInstances(undefined);
        setError(
          reason instanceof Error ? reason.message : "未能读取实例，请确认 LM Studio 服务已启动。",
        );
      } finally {
        if (seq === requestSeqRef.current) {
          setBusy(false);
        }
      }
    },
    [api],
  );

  // Invalidate stale probe results and in-flight requests whenever target URL or token changes.
  useEffect(() => {
    if (prevConnectionKeyRef.current === connectionKey) return;
    prevConnectionKeyRef.current = connectionKey;
    requestSeqRef.current += 1;
    setBusy(false);
    setInstances(undefined);
    setError(undefined);
    if (pendingAutoProbeRef.current) {
      pendingAutoProbeRef.current = false;
      if (isOpen && probePlan.canProbe) {
        refresh(probePlan);
      }
    }
  }, [connectionKey, isOpen, probePlan, refresh]);

  // Automatically probe once when the panel opens or after a save completes.
  useEffect(() => {
    if (!isOpen) return;
    if (!probePlanRef.current.canProbe) return;
    refresh(probePlanRef.current);
  }, [isOpen, revision, refresh]);

  if (!isOpen) {
    return (
      <section
        className="chatgpt-account-panel lmstudio-panel is-collapsed"
        aria-label="LM Studio 本地模型"
      >
        <header className="chatgpt-panel-header">
          <div className="chatgpt-panel-copy">
            <div className="chatgpt-title-row">
              <h2>LM Studio</h2>
              <span className="section-count">本地模型</span>
            </div>
            <p>使用本机或局域网已加载的语言模型与真实实例窗口，不会覆盖云端默认模型。</p>
          </div>
          <button type="button" className="secondary-button" onClick={() => setExpanded(true)}>
            配置本地模型
          </button>
        </header>
      </section>
    );
  }

  const requiresAuth = error !== undefined && /401|403|鉴权/u.test(error);
  const connectionReady = !busy && error === undefined && (instances?.length ?? 0) > 0;
  const connectionLabel = busy
    ? "检测中…"
    : error !== undefined
      ? requiresAuth
        ? "需填入 Token"
        : "未连接"
      : instances === undefined
        ? probePlan.canProbe
          ? "待检测"
          : "待保存后检测"
        : instances.length === 0
          ? "已连通 · 未加载模型"
          : `已连接 · ${String(instances.length)} 个模型`;

  const selectedValue = active ? (model ?? "auto") : "";
  const singleInstance = instances?.length === 1 ? instances[0] : undefined;
  const selectedInstance =
    selectedValue !== "" && selectedValue !== "auto"
      ? instances?.find((item) => item.id === selectedValue)
      : undefined;

  const autoOptionLabel =
    singleInstance !== undefined
      ? `自动跟随已加载模型（当前：${singleInstance.id}${singleInstance.contextWindow !== null ? ` · ${singleInstance.contextWindow.toLocaleString("en-US")} tokens` : ""}）`
      : "自动跟随单个已加载模型（单模型推荐）";

  const globalDefaultIsLocal = globalDefaultProvider === "lmstudio";
  const restoreTargetLabel =
    globalDefaultProvider !== undefined && globalDefaultProvider.length > 0
      ? `不使用本地模型（恢复全局默认 ${globalDefaultProvider}）`
      : "不使用本地模型（恢复默认云端模型）";

  function renderModelNote(): string {
    if (!probePlan.canProbe) {
      return probePlan.reason;
    }
    if (!active) {
      return "从下拉框选择模型即可启用本地聊天与定时任务（保存后生效，不影响云端默认模型）";
    }
    const globalSuffix = globalDefaultIsLocal
      ? "；全局默认 Provider 已设为 lmstudio（如需改回云端，请在下方「默认 LLM Provider」切换）"
      : "";
    if (selectedValue === "auto") {
      if (instances !== undefined && instances.length > 1) {
        return `当前已加载 ${String(instances.length)} 个实例，「自动跟随」仅在单模型下生效，请从列表选择具体实例${globalSuffix}`;
      }
      if (singleInstance !== undefined) {
        return `当前自动使用 ${singleInstance.id}；后续在 LM Studio 更换其他单个模型时无需重改配置${globalSuffix}`;
      }
      return `当 LM Studio 只加载 1 个模型时自动选用它，换模型后无需重改配置；加载多模型时请指定具体实例${globalSuffix}`;
    }
    if (selectedInstance !== undefined) {
      const winText =
        selectedInstance.contextWindow !== null
          ? `${selectedInstance.contextWindow.toLocaleString("en-US")} tokens`
          : "未报告窗口";
      return `已固定绑定实例 ${selectedInstance.id} · 实际加载窗口 ${winText}${globalSuffix}`;
    }
    return `已指定实例 ${selectedValue}（请确保该实例已在 LM Studio 中加载）${globalSuffix}`;
  }

  return (
    <section className="chatgpt-account-panel lmstudio-panel" aria-label="LM Studio 本地模型">
      <header className="chatgpt-panel-header">
        <div className="chatgpt-panel-copy">
          <div className="chatgpt-title-row">
            <h2>LM Studio</h2>
            <span className="section-count">{active ? "当前聊天模型" : "本地模型"}</span>
          </div>
          <p>
            连接本机或局域网已加载的本地模型。上下文窗口按实例读取，推理强度跟随 LM Studio 设置。
          </p>
        </div>
        {!active && (
          <button
            type="button"
            className="secondary-button chatgpt-quiet-button"
            onClick={() => setExpanded(false)}
          >
            收起
          </button>
        )}
      </header>

      <div className="chatgpt-fields">
        <div className="field-control">
          <div className="chatgpt-field-heading">
            <label htmlFor="lmstudio-base-url">服务地址</label>
            <span className={`chatgpt-connection ${connectionReady ? "is-ready" : ""}`}>
              <span className="status-dot" aria-hidden="true" />
              {connectionLabel}
            </span>
          </div>
          <input
            id="lmstudio-base-url"
            type="url"
            value={baseUrlValue ?? ""}
            placeholder={DEFAULT_LM_STUDIO_BASE_URL}
            autoComplete="off"
            spellCheck={false}
            aria-describedby="lmstudio-base-url-note"
            onChange={(event) => onBaseUrlChange(event.target.value)}
            onBlur={() => {
              onBaseUrlBlur();
            }}
          />
          <p className="chatgpt-field-note" id="lmstudio-base-url-note">
            默认本机 <code>{DEFAULT_LM_STUDIO_BASE_URL}</code>，粘贴服务根地址可自动补齐{" "}
            <code>/v1</code>
          </p>
        </div>

        <div className="field-control">
          <div className="chatgpt-field-heading">
            <label htmlFor="lmstudio-api-key">API Token（可选）</label>
            <div className="lmstudio-field-actions">
              {rawApiKeyText !== DEFAULT_TOKEN_ENV_REF && (
                <button
                  type="button"
                  className="text-button lmstudio-inline-action"
                  disabled={busy}
                  onClick={() => {
                    pendingAutoProbeRef.current = true;
                    onApiKeyChange(DEFAULT_TOKEN_ENV_REF);
                  }}
                >
                  填入 {DEFAULT_TOKEN_ENV_REF}
                </button>
              )}
              {(configuredSecret || rawApiKeyText.length > 0) && (
                <button
                  type="button"
                  className="text-button lmstudio-inline-action"
                  disabled={busy}
                  onClick={() => {
                    pendingAutoProbeRef.current = true;
                    onApiKeyChange(undefined);
                  }}
                >
                  清除
                </button>
              )}
            </div>
          </div>
          <input
            id="lmstudio-api-key"
            type={isEnvRef ? "text" : "password"}
            value={rawApiKeyText}
            placeholder={
              configuredSecret
                ? "已保存密钥 · 留空保持不变，输入新值可替换"
                : `免鉴权留空；开启鉴权填密钥或 ${DEFAULT_TOKEN_ENV_REF}`
            }
            autoComplete="new-password"
            spellCheck={false}
            aria-describedby="lmstudio-api-key-note"
            onChange={(event) => {
              const next = resolveSecretInput(event.target.value);
              onApiKeyChange(next.length > 0 ? next : undefined);
            }}
          />
          <p className="chatgpt-field-note" id="lmstudio-api-key-note">
            {configuredSecret
              ? "当前已保存密钥（脱敏保护中）；点「清除」可改回免鉴权连接"
              : "LM Studio 未开启服务端鉴权时留空即可；填好后点下方 ↻ 可直接测试连通"}
          </p>
        </div>
      </div>

      <div className="lmstudio-model-row">
        <div className="field-control">
          <div className="chatgpt-field-heading">
            <label htmlFor="lmstudio-model">聊天模型</label>
            <button
              type="button"
              className="chatgpt-refresh-button"
              disabled={busy || !probePlan.canProbe}
              aria-label="检测连接并刷新已加载模型"
              title="检测连接并刷新已加载模型"
              onClick={() => {
                refresh();
              }}
            >
              <span aria-hidden="true">↻</span>
            </button>
          </div>
          <select
            id="lmstudio-model"
            value={selectedValue}
            disabled={busy}
            aria-describedby="lmstudio-model-note"
            onChange={(event) => {
              const next = event.target.value;
              onSelectModel(next.length === 0 ? undefined : next);
            }}
          >
            {(!active || !globalDefaultIsLocal) && (
              <option value="">{active ? restoreTargetLabel : "选择本地模型以启用…"}</option>
            )}
            <option value="auto">{autoOptionLabel}</option>
            {selectedValue !== "" &&
              selectedValue !== "auto" &&
              !(instances ?? []).some((item) => item.id === selectedValue) && (
                <option value={selectedValue}>
                  固定实例：{selectedValue}（{instances === undefined ? "待检测" : "当前未加载"}）
                </option>
              )}
            {(instances ?? []).map((instance) => (
              <option key={instance.id} value={instance.id}>
                固定实例：{instance.id}（窗口{" "}
                {instance.contextWindow !== null
                  ? `${instance.contextWindow.toLocaleString("en-US")} tokens`
                  : "未报告"}
                ）
              </option>
            ))}
          </select>
          <p className="chatgpt-field-note" id="lmstudio-model-note">
            {renderModelNote()}
          </p>
        </div>
      </div>

      <div className="chatgpt-save-note">
        <span>
          修改先进入草稿，点击右上角「审阅并保存」后对聊天、定时任务及桌面服务生效，不会覆盖云端默认模型。
        </span>
      </div>

      {probePlan.canProbe && error === undefined && instances?.length === 0 && (
        <p className="chatgpt-feedback" role="status">
          服务已连接，但当前没有已加载的语言模型。请先在 LM Studio 加载模型后点击 ↻ 刷新。
        </p>
      )}
      {error !== undefined && (
        <p className="chatgpt-feedback is-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
