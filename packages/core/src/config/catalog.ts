import { z } from "zod";
import type { ModelCatalogData } from "@roll-agent/runtime/model-catalog";
import { listConfigGuidanceEntries, type ConfigGuidanceEntry } from "./guidance.ts";
import type { RegisteredAgent } from "../types/agent.ts";
import {
  CONFIGURABLE_LLM_PROVIDER_LABELS,
  CONFIGURABLE_LLM_PROVIDER_OPTIONS,
  DEFAULT_CONFIG,
  DEFAULT_LLM_MODELS,
} from "./defaults.ts";
import { normalizeUserPath } from "./key-codec.ts";
import { isRollConfigReadOnlyPath } from "./edit-policy.ts";
import { rollConfigSchema } from "./schema.ts";
import { isRollConfigSecretPath } from "./secret-policy.ts";

export const CONFIG_CATALOG_NODE_KINDS = [
  "object",
  "record",
  "array",
  "string",
  "number",
  "boolean",
  "enum",
  "unknown",
] as const;
export type ConfigCatalogNodeKind = (typeof CONFIG_CATALOG_NODE_KINDS)[number];

export const CONFIG_FIELD_WIDGETS = [
  "text",
  "password",
  "url",
  "path",
  "textarea",
  "number",
  "duration",
  "switch",
  "select",
  "string-list",
  "record",
  "object",
] as const;
export type ConfigFieldWidget = (typeof CONFIG_FIELD_WIDGETS)[number];

interface ConfigCatalogNodeBase {
  readonly kind: ConfigCatalogNodeKind;
  readonly path: readonly string[];
  readonly title: string;
  readonly description?: string;
  readonly defaultBehavior?: string;
  readonly example?: string;
  readonly setupCommand?: string;
  readonly effectiveRequired: boolean;
  readonly persistedRequired: boolean;
  readonly defaultValue?: unknown;
  readonly widget: ConfigFieldWidget;
  readonly secret: boolean;
  readonly readOnly: boolean;
}

export interface ConfigNumberConstraints {
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum: boolean;
  readonly exclusiveMaximum: boolean;
  readonly integer: boolean;
}

export interface ConfigObjectCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "object";
  readonly fields: Readonly<Record<string, ConfigCatalogNode>>;
}

export interface ConfigRecordKeyOption {
  readonly value: string;
  readonly label: string;
  readonly hint?: string;
}

export interface ConfigRecordCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "record";
  readonly value: ConfigCatalogNode;
  readonly keyOptions?: readonly ConfigRecordKeyOption[];
  readonly keySuggestions?: readonly ConfigRecordKeyOption[];
}

export interface ConfigArrayCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "array";
  readonly item: ConfigCatalogNode;
}

export interface ConfigEnumCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "enum";
  readonly options: readonly string[];
  readonly optionLabels?: Readonly<Record<string, string>>;
}

export interface ConfigLeafCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "string" | "boolean" | "unknown";
}

export interface ConfigNumberCatalogNode extends ConfigCatalogNodeBase {
  readonly kind: "number";
  readonly constraints: ConfigNumberConstraints;
}

export type ConfigCatalogNode =
  | ConfigObjectCatalogNode
  | ConfigRecordCatalogNode
  | ConfigArrayCatalogNode
  | ConfigEnumCatalogNode
  | ConfigNumberCatalogNode
  | ConfigLeafCatalogNode;

export interface AgentEnvCatalogField {
  readonly name: string;
  readonly title: string;
  readonly description?: string;
  readonly example?: string;
  readonly defaultValue?: string;
  readonly required: boolean;
  readonly type: "string" | "boolean" | "number" | "json" | "url";
  readonly widget: "text" | "password" | "url" | "number" | "switch" | "textarea";
  readonly secret: boolean;
  readonly configurable: boolean;
  readonly sourcePath?: readonly string[];
}

export interface AgentConfigCatalog {
  readonly name: string;
  readonly description: string;
  readonly ownership: RegisteredAgent["runtime"]["ownership"];
  readonly fields: readonly AgentEnvCatalogField[];
}

export interface RollConfigCatalog {
  readonly schemaVersion: 1;
  readonly root: ConfigObjectCatalogNode;
  readonly agents: readonly AgentConfigCatalog[];
  readonly modelCatalog?: ModelCatalogData;
}

const LLM_PROVIDER_KEY_OPTIONS: readonly ConfigRecordKeyOption[] =
  CONFIGURABLE_LLM_PROVIDER_OPTIONS.map((value) =>
    value === "lmstudio"
      ? {
          value,
          label: CONFIGURABLE_LLM_PROVIDER_LABELS.lmstudio,
          hint: "从已加载实例读取模型 ID 和窗口（免鉴权可留空 api-key）",
        }
      : {
          value,
          label: CONFIGURABLE_LLM_PROVIDER_LABELS[value],
          hint: `默认模型 ${DEFAULT_LLM_MODELS[value]}`,
        },
  );

const RECORD_KEY_OPTIONS_BY_PATH: Readonly<Record<string, readonly ConfigRecordKeyOption[]>> = {
  "llm.providers": LLM_PROVIDER_KEY_OPTIONS,
};

const BUILTIN_APPROVAL_TOOL_SUGGESTIONS: readonly ConfigRecordKeyOption[] = [
  { value: "roll.bash", label: "内建 POSIX Shell 命令", hint: "macOS / Linux" },
  { value: "roll.powershell", label: "内建 PowerShell 命令", hint: "Windows PowerShell 7+" },
  { value: "roll.exec_command", label: "内建后台命令会话", hint: "跨轮长命令启动" },
  { value: "roll.edit_file", label: "内建文件局部编辑", hint: "工作区文件修改" },
  { value: "roll.write_file", label: "内建文件写入", hint: "新建或覆盖文件" },
  { value: "roll.verify_file", label: "内建文件校验", hint: "运行检查或验证命令" },
  { value: "roll.schedule_create", label: "创建定时任务", hint: "登记新调度任务" },
  { value: "roll.schedule_extend", label: "追加定时任务轮数", hint: "延长已结束任务额度" },
];

const RECORD_KEY_SUGGESTIONS_BY_PATH: Readonly<Record<string, readonly ConfigRecordKeyOption[]>> = {
  "runtime.approval.overrides": BUILTIN_APPROVAL_TOOL_SUGGESTIONS,
};

const PROVIDER_SELECT_PATHS: ReadonlySet<string> = new Set([
  "llm.defaultProvider",
  "runtime.provider",
]);

export function buildRollConfigCatalog(
  agents: readonly RegisteredAgent[] = [],
  modelCatalog?: ModelCatalogData,
): RollConfigCatalog {
  const root = buildCatalogNode(rollConfigSchema, [], DEFAULT_CONFIG);
  if (root.kind !== "object") {
    throw new Error("rollConfigSchema root must be an object");
  }
  return {
    schemaVersion: 1,
    root,
    agents: agents.map(buildAgentConfigCatalog),
    ...(modelCatalog === undefined ? {} : { modelCatalog }),
  };
}

function buildCatalogNode(
  schema: z.core.$ZodType,
  path: readonly string[],
  defaultValue: unknown,
): ConfigCatalogNode {
  const effectiveRequired = !z.safeParse(schema, undefined).success;
  const unwrapped = unwrapSchema(schema);
  const metadata = findGuidance(path);
  const base = buildNodeBase(schema, path, defaultValue, effectiveRequired, metadata);

  if (unwrapped instanceof z.ZodObject) {
    const defaultRecord = isRecord(defaultValue) ? defaultValue : {};
    const fields = Object.fromEntries(
      Object.entries(unwrapped.shape).map(([key, child]) => {
        if (!(child instanceof z.ZodType)) {
          throw new Error(`Unsupported Zod object field at ${[...path, key].join(".")}`);
        }
        return [key, buildCatalogNode(child, [...path, key], defaultRecord[key])];
      }),
    );
    return { ...base, kind: "object", widget: "object", fields };
  }

  if (unwrapped instanceof z.ZodRecord) {
    const joinedPath = path.join(".");
    const keyOptions = RECORD_KEY_OPTIONS_BY_PATH[joinedPath];
    const keySuggestions = RECORD_KEY_SUGGESTIONS_BY_PATH[joinedPath];
    return {
      ...base,
      kind: "record",
      widget: "record",
      value: buildCatalogNode(unwrapped.valueType, [...path, "*"], undefined),
      ...(keyOptions ? { keyOptions } : {}),
      ...(keySuggestions ? { keySuggestions } : {}),
    };
  }

  if (unwrapped instanceof z.ZodArray) {
    return {
      ...base,
      kind: "array",
      widget: unwrapped.element instanceof z.ZodString ? "string-list" : "object",
      item: buildCatalogNode(unwrapped.element, [...path, "*"], undefined),
    };
  }

  if (
    unwrapped instanceof z.ZodEnum &&
    unwrapped.options.every((option) => typeof option === "string")
  ) {
    return {
      ...base,
      kind: "enum",
      widget: "select",
      options: unwrapped.options,
      ...(metadata?.optionLabels !== undefined ? { optionLabels: metadata.optionLabels } : {}),
    };
  }

  if (unwrapped instanceof z.ZodString) {
    if (PROVIDER_SELECT_PATHS.has(path.join("."))) {
      return {
        ...base,
        kind: "enum",
        widget: "select",
        options:
          path.join(".") === "runtime.provider"
            ? [...CONFIGURABLE_LLM_PROVIDER_OPTIONS, "chatgpt"]
            : [...CONFIGURABLE_LLM_PROVIDER_OPTIONS],
        optionLabels: { lmstudio: CONFIGURABLE_LLM_PROVIDER_LABELS.lmstudio },
      };
    }
    return { ...base, kind: "string", widget: inferStringWidget(path) };
  }
  if (unwrapped instanceof z.ZodNumber) {
    return {
      ...base,
      kind: "number",
      widget: path.at(-1)?.endsWith("Ms") === true ? "duration" : "number",
      constraints: deriveNumberConstraints(unwrapped),
    };
  }
  if (unwrapped instanceof z.ZodBoolean) {
    return { ...base, kind: "boolean", widget: "switch" };
  }
  return { ...base, kind: "unknown", widget: "textarea" };
}

function deriveNumberConstraints(schema: z.ZodNumber): ConfigNumberConstraints {
  let minimum: { readonly value: number; readonly exclusive: boolean } | undefined;
  let maximum: { readonly value: number; readonly exclusive: boolean } | undefined;

  for (const check of schema._zod.def.checks ?? []) {
    if (check instanceof z.core.$ZodCheckGreaterThan) {
      const { value, inclusive } = check._zod.def;
      if (typeof value !== "number") continue;
      if (
        minimum === undefined ||
        value > minimum.value ||
        (value === minimum.value && !inclusive)
      ) {
        minimum = { value, exclusive: !inclusive };
      }
      continue;
    }
    if (check instanceof z.core.$ZodCheckLessThan) {
      const { value, inclusive } = check._zod.def;
      if (typeof value !== "number") continue;
      if (
        maximum === undefined ||
        value < maximum.value ||
        (value === maximum.value && !inclusive)
      ) {
        maximum = { value, exclusive: !inclusive };
      }
    }
  }

  return {
    ...(minimum !== undefined ? { minimum: minimum.value } : {}),
    ...(maximum !== undefined ? { maximum: maximum.value } : {}),
    exclusiveMinimum: minimum?.exclusive ?? false,
    exclusiveMaximum: maximum?.exclusive ?? false,
    integer: schema.isInt,
  };
}

function buildNodeBase(
  schema: z.core.$ZodType,
  path: readonly string[],
  defaultValue: unknown,
  effectiveRequired: boolean,
  metadata: ConfigGuidanceEntry | undefined,
): ConfigCatalogNodeBase {
  const resolvedDefault =
    defaultValue !== undefined ? { defaultValue } : inferSchemaDefault(schema);
  return {
    kind: "unknown",
    path,
    title: metadata?.title ?? humanizePathSegment(path.at(-1) ?? "Roll configuration"),
    ...(metadata?.purpose !== undefined ? { description: metadata.purpose } : {}),
    ...(metadata?.defaultBehavior !== undefined
      ? { defaultBehavior: metadata.defaultBehavior }
      : {}),
    ...(metadata?.example !== undefined ? { example: metadata.example } : {}),
    ...(metadata?.setupCommand !== undefined ? { setupCommand: metadata.setupCommand } : {}),
    effectiveRequired,
    persistedRequired: effectiveRequired && !("defaultValue" in resolvedDefault),
    ...resolvedDefault,
    widget: "text",
    secret: isRollConfigSecretPath(path),
    readOnly: isRollConfigReadOnlyPath(path),
  };
}

function inferSchemaDefault(schema: z.core.$ZodType): { readonly defaultValue: unknown } | object {
  const parsed = z.safeParse(schema, undefined);
  return parsed.success && parsed.data !== undefined ? { defaultValue: parsed.data } : {};
}

function unwrapSchema(schema: z.core.$ZodType): z.core.$ZodType {
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodCatch ||
    schema instanceof z.ZodReadonly
  ) {
    return unwrapSchema(schema.unwrap());
  }
  if (schema instanceof z.ZodPipe) {
    return unwrapSchema(schema.in instanceof z.ZodTransform ? schema.out : schema.in);
  }
  return schema;
}

function buildAgentConfigCatalog(agent: RegisteredAgent): AgentConfigCatalog {
  const required = new Set((agent.skill.env?.required ?? []).map((field) => field.name));
  const declarations = [...(agent.skill.env?.required ?? []), ...(agent.skill.env?.optional ?? [])];
  return {
    name: agent.skill.name,
    description: agent.skill.description,
    ownership: agent.runtime.ownership,
    fields: declarations.map((declaration) => {
      const type = declaration.type ?? inferAgentEnvType(declaration.name);
      const secret = declaration.secret ?? true;
      const configurable =
        declaration.configurable ?? declaration.name !== "BROWSER_INSTANCES_JSON";
      const sourcePath =
        declaration.sourcePath ??
        (declaration.name === "BROWSER_INSTANCES_JSON" ? ["browser", "instances"] : undefined);
      return {
        name: declaration.name,
        title: humanizeEnvName(declaration.name),
        ...(declaration.purpose !== undefined ? { description: declaration.purpose } : {}),
        ...(declaration.example !== undefined ? { example: declaration.example } : {}),
        ...(declaration.default !== undefined ? { defaultValue: declaration.default } : {}),
        required: required.has(declaration.name),
        type,
        widget: inferAgentEnvWidget(type, secret),
        secret,
        configurable,
        ...(sourcePath !== undefined ? { sourcePath } : {}),
      };
    }),
  };
}

function inferAgentEnvType(name: string): AgentEnvCatalogField["type"] {
  if (name.endsWith("_JSON")) return "json";
  if (name.endsWith("_ENABLED") || name.startsWith("ENABLE_")) return "boolean";
  if (name.endsWith("_MS") || name.endsWith("_TIMEOUT")) return "number";
  if (name.endsWith("_URL") || name.endsWith("_URI")) return "url";
  return "string";
}

function inferAgentEnvWidget(
  type: AgentEnvCatalogField["type"],
  secret: boolean,
): AgentEnvCatalogField["widget"] {
  if (secret) return "password";
  switch (type) {
    case "boolean":
      return "switch";
    case "number":
      return "number";
    case "json":
      return "textarea";
    case "url":
      return "url";
    case "string":
      return "text";
  }
}

function inferStringWidget(path: readonly string[]): ConfigFieldWidget {
  if (isRollConfigSecretPath(path)) return "password";
  const leaf = path.at(-1) ?? "";
  if (/(?:Url|Uri)$/u.test(leaf)) return "url";
  if (/(?:Dir|Path)$/u.test(leaf)) return "path";
  if (leaf === "profileColor") return "text";
  return "text";
}

function findGuidance(path: readonly string[]): ConfigGuidanceEntry | undefined {
  return listConfigGuidanceEntries().find((entry) => {
    const pattern = normalizeGuidancePattern(entry.path);
    return (
      pattern.length === path.length &&
      pattern.every((segment, index) => segment === "*" || segment === path[index])
    );
  });
}

function normalizeGuidancePattern(path: string): readonly string[] {
  const parts = path.split(".");
  const normalized = normalizeUserPath(parts);
  return normalized.map((part) => (part.startsWith("<") && part.endsWith(">") ? "*" : part));
}

function humanizePathSegment(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[-_]/gu, " ")
    .replace(/^./u, (character) => character.toUpperCase());
}

function humanizeEnvName(name: string): string {
  return name
    .toLowerCase()
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
