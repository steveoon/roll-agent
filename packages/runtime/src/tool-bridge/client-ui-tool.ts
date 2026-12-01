import { jsonSchema, tool, type Schema, type ToolSet } from "ai";
import type { JSONValue } from "@ai-sdk/provider";
import * as z from "zod/v4";
import {
  clientUiPatchPayloadSchema,
  clientUiRevisionSchema,
  clientUiTargetScopeSchema,
  type ClientUiOperation,
  type ClientUiPatchPayload,
  type ClientUiRequestResult,
  type ClientUiRevision,
  type ClientUiTargetScope,
} from "@roll-agent/protocol";
import type { ToolRegistry } from "./naming.ts";
import { modelToolInputSchema } from "./model-input-schema.ts";
import {
  TOOL_OUTCOME_KINDS,
  failedToolResult,
  successfulToolResult,
  toolResultToModelOutput,
  type NormalizedToolResult,
} from "./normalize-result.ts";
import {
  TOOL_RESOURCE_ACCESS_MODES,
  executeCoordinatedTool,
  type ToolExecutionCoordinator,
  type ToolExecutionPlan,
} from "./tool-execution-coordinator.ts";

export const CLIENT_UI_TOOL_AGENT_NAME = "roll";
export const CLIENT_UI_INSPECT_TOOL_NAME = "client_ui_inspect";
export const CLIENT_UI_UPDATE_TOOL_NAME = "client_ui_update";

export const clientUiInspectInputSchema = z
  .object({
    includeCatalog: z
      .boolean()
      .optional()
      .describe("是否附带客户端支持的积木目录与主题 Token 规范（默认 true，通常无需显式传参）"),
  })
  .strict()
  .readonly();

export type ClientUiInspectInput = z.output<typeof clientUiInspectInputSchema>;

const clientUiActArgsSchema = z.record(z.string(), z.unknown());

export const clientUiUpdateInputSchema = z
  .object({
    operation: z
      .enum(["patch", "act"])
      .describe("操作类型：patch 更新壳层或右侧自由工作台，act 代操作工作台组件"),
    summary: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("operation='patch' 时必填：面向用户的简短变更摘要"),
    targetScope: clientUiTargetScopeSchema
      .optional()
      .describe("operation='patch' 时可选：生效范围 global 或 project"),
    expectedRevision: clientUiRevisionSchema
      .optional()
      .describe(
        "可选乐观并发基线版本号：基于最近一次 snapshot/patch 返回的 revision 更新已有界面状态或代操作组件时传入，防止旧快照覆盖用户最新交互",
      ),
    payload: clientUiPatchPayloadSchema
      .optional()
      .describe(
        "operation='patch' 时必填：kind='shell' 调整受控外观/全局快捷动作；kind='workbench' 管理右侧多命名自由工作台（intent='create' 新建独立工作台不覆盖已有面板，intent='upsert' 默认更新当前或指定 workbenchId 工作台，intent='switch' 切换到已有非空白 workbenchId 必填，intent='delete' 删除指定非空白 workbenchId 必填；quickActions 可挂载最多 6 个仅在该工作台展开时显示的专属顶栏快捷按钮）",
      ),
    componentId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("operation='act' 时必填：目标工作台组件 ID"),
    action: z.string().min(1).max(128).optional().describe("operation='act' 时必填：组件动作名称"),
    args: clientUiActArgsSchema
      .optional()
      .describe("operation='act' 时可选：传递给组件动作的参数对象"),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.operation === "patch") {
      if (value.summary === undefined) {
        context.addIssue({
          code: "custom",
          message: "summary is required when operation is 'patch'",
          path: ["summary"],
        });
      }
      if (value.payload === undefined) {
        context.addIssue({
          code: "custom",
          message: "payload is required when operation is 'patch'",
          path: ["payload"],
        });
      }
      for (const forbidden of ["componentId", "action", "args"] as const) {
        if (value[forbidden] !== undefined) {
          context.addIssue({
            code: "custom",
            message: `${forbidden} is only allowed when operation is 'act'`,
            path: [forbidden],
          });
        }
      }
      return;
    }

    if (value.componentId === undefined) {
      context.addIssue({
        code: "custom",
        message: "componentId is required when operation is 'act'",
        path: ["componentId"],
      });
    }
    if (value.action === undefined) {
      context.addIssue({
        code: "custom",
        message: "action is required when operation is 'act'",
        path: ["action"],
      });
    }
    for (const forbidden of ["summary", "targetScope", "payload"] as const) {
      if (value[forbidden] !== undefined) {
        context.addIssue({
          code: "custom",
          message: `${forbidden} is only allowed when operation is 'patch'`,
          path: [forbidden],
        });
      }
    }
  })
  .readonly();

export type ClientUiUpdateInput = z.output<typeof clientUiUpdateInputSchema>;

export interface ClientUiToolContext {
  readonly sessionId: string;
  isAvailable(): boolean;
  request(
    operation: ClientUiOperation,
    abortSignal: AbortSignal | undefined,
  ): Promise<ClientUiRequestResult>;
}

export interface BuiltClientUiToolset {
  readonly inspectId: string;
  readonly updateId: string;
  readonly inspectTools: ToolSet;
  readonly updateTools: ToolSet;
  readonly tools: ToolSet;
}

function toInspectOperation(input: ClientUiInspectInput): ClientUiOperation {
  return {
    operation: "snapshot",
    ...(typeof input.includeCatalog === "boolean" ? { includeCatalog: input.includeCatalog } : {}),
  };
}

function toUpdateOperation(input: ClientUiUpdateInput): ClientUiOperation {
  const expectedRevision: ClientUiRevision | undefined = input.expectedRevision;
  if (input.operation === "patch") {
    if (input.summary === undefined || input.payload === undefined) {
      throw new Error("client_ui_update patch requires summary and payload");
    }
    const summary: string = input.summary;
    const payload: ClientUiPatchPayload = input.payload;
    const targetScope: ClientUiTargetScope | undefined = input.targetScope;
    return {
      operation: "patch",
      summary,
      ...(targetScope === undefined ? {} : { targetScope }),
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      payload,
    };
  }
  if (input.componentId === undefined || input.action === undefined) {
    throw new Error("client_ui_update act requires componentId and action");
  }
  return {
    operation: "act",
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    componentId: input.componentId,
    action: input.action,
    ...(input.args === undefined ? {} : { args: input.args }),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function coerceBooleanString(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  return value;
}

function coerceDecimalIntString(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  if (!/^-?\d+$/u.test(trimmed)) {
    return value;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : value;
}

function parseSerializedJsonObject(value: unknown): unknown {
  if (typeof value !== "string" || !value.trimStart().startsWith("{")) {
    return value;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return isPlainRecord(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

const NON_NULLABLE_OPTIONAL_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  "tokens",
  "workbenchId",
  "intent",
  "open",
  "title",
  "widthPx",
]);

function normalizePatchPayloadInput(rawPayload: unknown): unknown {
  const candidate = parseSerializedJsonObject(rawPayload);
  if (!isPlainRecord(candidate)) {
    return candidate;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(candidate)) {
    if (NON_NULLABLE_OPTIONAL_PAYLOAD_KEYS.has(key) && (entry === null || entry === undefined)) {
      continue;
    }
    if (entry === undefined) {
      continue;
    }
    out[key] = entry;
  }
  if ("open" in out && out.open !== undefined) {
    out.open = coerceBooleanString(out.open);
  }
  if ("widthPx" in out && out.widthPx !== undefined) {
    out.widthPx = coerceDecimalIntString(out.widthPx);
  }
  if ("surface" in out && isPlainRecord(out.surface)) {
    const surface: Record<string, unknown> = {};
    for (const [surfaceKey, surfaceEntry] of Object.entries(out.surface)) {
      if (
        (surfaceKey === "state" || surfaceKey === "props") &&
        (surfaceEntry === null || surfaceEntry === undefined)
      ) {
        continue;
      }
      if (surfaceEntry !== undefined) {
        surface[surfaceKey] = surfaceEntry;
      }
    }
    if ("specVersion" in surface && surface.specVersion !== undefined) {
      surface.specVersion = coerceDecimalIntString(surface.specVersion);
    }
    out.surface = surface;
  }
  return out;
}

function normalizeInspectGatewayInput(rawInput: unknown): unknown {
  if (!isPlainRecord(rawInput)) {
    return rawInput;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(rawInput)) {
    if (key === "includeCatalog") {
      if (entry !== null && entry !== undefined) {
        out.includeCatalog = coerceBooleanString(entry);
      }
      continue;
    }
    out[key] = entry;
  }
  return out;
}

const OPTIONAL_TOP_LEVEL_UPDATE_KEYS: ReadonlySet<string> = new Set([
  "summary",
  "targetScope",
  "expectedRevision",
  "payload",
  "componentId",
  "action",
  "args",
]);

function normalizeUpdateGatewayInput(rawInput: unknown): unknown {
  if (!isPlainRecord(rawInput)) {
    return rawInput;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(rawInput)) {
    if (OPTIONAL_TOP_LEVEL_UPDATE_KEYS.has(key) && (entry === null || entry === undefined)) {
      continue;
    }
    if (key === "expectedRevision") {
      out.expectedRevision = coerceDecimalIntString(entry);
      continue;
    }
    if (key === "payload") {
      out.payload = normalizePatchPayloadInput(entry);
      continue;
    }
    if (key === "args") {
      out.args = parseSerializedJsonObject(entry);
      continue;
    }
    out[key] = entry;
  }
  return out;
}

function withGatewayInputNormalization<Input>(
  schema: Schema<Input>,
  normalize: (raw: unknown) => unknown,
): Schema<Input> {
  const baseValidate = schema.validate;
  return jsonSchema(
    () => schema.jsonSchema,
    baseValidate === undefined
      ? {}
      : {
          validate: (raw) => baseValidate(normalize(raw)),
        },
  );
}

export const clientUiInspectToolInputSchema: Schema<ClientUiInspectInput> =
  withGatewayInputNormalization(
    modelToolInputSchema(clientUiInspectInputSchema),
    normalizeInspectGatewayInput,
  );

export const clientUiUpdateToolInputSchema: Schema<ClientUiUpdateInput> =
  withGatewayInputNormalization(
    modelToolInputSchema(clientUiUpdateInputSchema),
    normalizeUpdateGatewayInput,
  );

function toJsonValue(value: unknown): JSONValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => toJsonValue(entry));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, JSONValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        out[key] = toJsonValue(entry);
      }
    }
    return out;
  }
  return value === undefined ? null : String(value);
}

function resultForModel(result: ClientUiRequestResult): NormalizedToolResult {
  if (result.status === "ok") {
    const display = {
      status: result.status,
      revision: result.revision,
      ...(result.summary !== undefined ? { summary: result.summary } : {}),
    };
    return successfulToolResult(display, {
      raw: result,
      model: { type: "json", value: toJsonValue(result) },
    });
  }
  if (result.status === "rejected") {
    const display = {
      status: result.status,
      reason: result.reason,
      ...(result.issues !== undefined ? { issues: result.issues } : {}),
    };
    return failedToolResult(TOOL_OUTCOME_KINDS.invalidInput, display, {
      raw: result,
      reason: result.reason,
      model: { type: "error-json", value: toJsonValue(result) },
    });
  }
  const display = {
    status: result.status,
    reason: result.reason,
  };
  return failedToolResult(TOOL_OUTCOME_KINDS.toolFailed, display, {
    raw: result,
    reason: result.reason,
    model: { type: "error-json", value: toJsonValue(result) },
  });
}

function unavailableResult(): NormalizedToolResult {
  return resultForModel({
    status: "unavailable",
    reason: "当前客户端不再支持界面定制与工作台操作请求",
  });
}

export function buildClientUiToolset(
  context: ClientUiToolContext,
  registry: ToolRegistry,
  coordinator: ToolExecutionCoordinator,
): BuiltClientUiToolset {
  const resourceKey = `session:${context.sessionId}:client-ui`;
  const inspectId = registry.register(CLIENT_UI_TOOL_AGENT_NAME, CLIENT_UI_INSPECT_TOOL_NAME, {
    annotations: { readOnlyHint: true },
  });
  const updateId = registry.register(CLIENT_UI_TOOL_AGENT_NAME, CLIENT_UI_UPDATE_TOOL_NAME);

  const inspectPlan: ToolExecutionPlan = {
    prepare: () => (context.isAvailable() ? undefined : unavailableResult()),
    resources: () => [
      {
        key: resourceKey,
        mode: TOOL_RESOURCE_ACCESS_MODES.read,
      },
    ],
    revalidateExecution: () => (context.isAvailable() ? undefined : unavailableResult()),
  };

  const updatePlan: ToolExecutionPlan = {
    prepare: () => (context.isAvailable() ? undefined : unavailableResult()),
    resources: () => [
      {
        key: resourceKey,
        mode: TOOL_RESOURCE_ACCESS_MODES.write,
      },
    ],
    revalidateExecution: () => (context.isAvailable() ? undefined : unavailableResult()),
  };

  coordinator.register(inspectId, inspectPlan);
  coordinator.register(updateId, updatePlan);

  const inspectTools: ToolSet = {
    [inspectId]: tool({
      description:
        "读取当前桌面客户端界面的实时状态快照与完整组件契约（无参调用默认即返回实时状态、主题 Token 清单、右侧自由工作台 catalog 积木/联动规范及已挂载组件的 actions 参数签名）。",
      inputSchema: clientUiInspectToolInputSchema,
      toModelOutput: ({ output }) => toolResultToModelOutput(output),
      execute: async (input, options): Promise<NormalizedToolResult> =>
        executeCoordinatedTool(
          coordinator,
          inspectPlan,
          inspectId,
          options.toolCallId,
          input,
          options.abortSignal,
          async () =>
            context.isAvailable()
              ? resultForModel(
                  await context.request(toInspectOperation(input), options.abortSignal),
                )
              : unavailableResult(),
        ),
    }),
  };

  const updateTools: ToolSet = {
    [updateId]: tool({
      description:
        "实时更新当前桌面客户端受控壳层（主题 Token、密度、全局工具栏快捷动作）或右侧多命名自由工作台（intent: 'create' 新建独立工作台不覆盖已有工作台、'upsert' 默认更新当前或指定 workbenchId、'switch' 切换到已有 workbenchId、'delete' 删除指定 workbenchId；quickActions 可挂载最多 6 个仅在该工作台展开时显示的专属顶栏快捷按钮；surface: null 清空面板），或触发工作台内指定组件的交互动作。",
      inputSchema: clientUiUpdateToolInputSchema,
      toModelOutput: ({ output }) => toolResultToModelOutput(output),
      execute: async (input, options): Promise<NormalizedToolResult> =>
        executeCoordinatedTool(
          coordinator,
          updatePlan,
          updateId,
          options.toolCallId,
          input,
          options.abortSignal,
          async () =>
            context.isAvailable()
              ? resultForModel(await context.request(toUpdateOperation(input), options.abortSignal))
              : unavailableResult(),
        ),
    }),
  };

  return {
    inspectId,
    updateId,
    inspectTools,
    updateTools,
    tools: {
      ...inspectTools,
      ...updateTools,
    },
  };
}
