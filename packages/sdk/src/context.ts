import { z } from "zod";

/** Agent 日志级别 */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** Agent 上下文中的日志接口 */
export interface AgentLogger {
  readonly debug: (message: string) => void;
  readonly info: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly error: (message: string) => void;
}

/** 单次 MCP Sampling 文本生成选项。 */
export const AgentGenerateTextOptionsSchema = z
  .object({
    /** MCP Sampling 输出上限；省略时为 1024，最大 8192。 */
    maxOutputTokens: z.number().int().min(1).max(8192).optional(),
  })
  .strict();

export type AgentGenerateTextOptions = Readonly<z.infer<typeof AgentGenerateTextOptionsSchema>>;

/** Agent 上下文中的 LLM 接口（通过 MCP Sampling 访问指挥官 LLM） */
export interface AgentLLM {
  /** 明确达到输出上限的响应会抛错，不返回可能被截断的文本。 */
  readonly generateText: (prompt: string, options?: AgentGenerateTextOptions) => Promise<string>;
}

/** 受信任宿主通过 MCP 请求级 `_meta` 透传的 Desktop Browser Bridge 键名。 */
export const ROLL_DESKTOP_BROWSER_META_KEY = "roll/desktopBrowser" as const;

/** 受信任宿主透传的 Desktop Browser Bridge 上下文契约。 */
export const DesktopBrowserHostContextSchema = z
  .object({
    bridgeUrl: z.string().url(),
    authToken: z.string().min(1),
    threadId: z.string().min(1),
    turnId: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (value) => {
      try {
        const parsed = new URL(value.bridgeUrl);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "bridgeUrl must use http: or https: protocol" },
  );

export type DesktopBrowserHostContext = Readonly<z.infer<typeof DesktopBrowserHostContextSchema>>;

/**
 * 由受信任宿主经 MCP 请求级 `_meta` 注入的只读上下文。
 * 该对象与模型传入的 tool `arguments` 隔离，模型无法伪造或覆盖。
 */
export interface AgentHostContext {
  readonly desktopBrowser?: DesktopBrowserHostContext;
}

/** Agent 运行时上下文 */
export interface AgentContext {
  readonly llm: AgentLLM;
  readonly logger: AgentLogger;
  /**
   * 当前 MCP 请求的取消信号（per-request）。
   *
   * 客户端超时或主动取消时触发。工具（尤其是排队等待共享资源的工具）
   * 应在开始不可逆操作前检查该信号，避免执行已被客户端放弃的"幽灵操作"。
   */
  readonly signal?: AbortSignal;
  /**
   * 由受信任宿主经 MCP 请求级 `_meta` 注入的只读上下文（per-request）。
   */
  readonly hostContext?: AgentHostContext;
}

/** 日志级别优先级 */
const LOG_LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/**
 * 创建一个基于 stderr 的 Agent Logger。
 *
 * MCP Server 通过 stdio 通信，因此日志必须输出到 stderr 以避免干扰协议。
 */
export function createAgentLogger(agentName: string, minLevel: LogLevel = "info"): AgentLogger {
  const minPriority = LOG_LEVEL_PRIORITY[minLevel];

  const write = (level: LogLevel, message: string): void => {
    if (LOG_LEVEL_PRIORITY[level] < minPriority) return;
    const timestamp = new Date().toISOString();
    const tag = level.toUpperCase().padEnd(5);
    console.error(`${timestamp} [${tag}] [${agentName}] ${message}`);
  };

  return {
    debug: (message) => write("debug", message),
    info: (message) => write("info", message),
    warn: (message) => write("warn", message),
    error: (message) => write("error", message),
  };
}
