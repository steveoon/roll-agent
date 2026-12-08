export { defineAgent } from "./define-agent.ts";
export type { DefineAgentOptions, ToolResultImage } from "./define-agent.ts";
export { defineTool } from "./define-tool.ts";
export {
  DesktopBrowserHostContextSchema,
  ROLL_DESKTOP_BROWSER_META_KEY,
  createAgentLogger,
} from "./context.ts";
export type {
  AgentContext,
  AgentHostContext,
  AgentGenerateTextOptions,
  AgentLogger,
  AgentLLM,
  DesktopBrowserHostContext,
  LogLevel,
} from "./context.ts";
export { StructuredToolError, isStructuredToolError } from "./tool-error.ts";
export type { StructuredToolErrorPayload } from "./tool-error.ts";
export type {
  AnyToolDefinition,
  ToolDefinition,
  AgentDefinition,
  RunnableAgent,
  TransportConfig,
  ListenOptions,
  ToolResourceAccessMode,
  ToolResourceHint,
  ToolResourceHintKind,
} from "./types/index.ts";
export { TOOL_RESOURCE_ACCESS_MODES, TOOL_RESOURCE_HINT_KINDS } from "./types/index.ts";

export type { AppOutputDeclaration, AppOutputContract } from "@roll-agent/protocol/app-output";
