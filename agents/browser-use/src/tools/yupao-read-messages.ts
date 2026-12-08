import { StructuredToolError, defineTool } from "@roll-agent/sdk";
import { DESKTOP_BRIDGE_ERROR_CODES } from "@roll-agent/browser";
import { z } from "zod";
import { getContextManager, getRuntime } from "../runtime-holder.ts";
import { parseMessageList } from "../pages/yupao/message-list.ts";

const ReadMessagesInputSchema = z.object({
  limit: z.number().optional().describe("最多返回的消息条数"),
});

const MessageItemSchema = z.object({
  conversationId: z.string(),
  candidateName: z.string(),
  lastMessage: z.string(),
  unreadCount: z.number(),
  timestamp: z.string(),
});

const ReadMessagesOutputSchema = z.object({
  messages: z.array(MessageItemSchema),
  total: z.number(),
});

export const yupaoReadMessages = defineTool({
  name: "yupao_read_messages",
  description: "读取鱼泡未读消息列表",
  input: ReadMessagesInputSchema,
  output: ReadMessagesOutputSchema,
  execute: async (input, ctx) => {
    const runtime = getRuntime();
    if (runtime.mode === "desktop-bridge" || ctx.hostContext?.desktopBrowser !== undefined) {
      throw new StructuredToolError({
        code: DESKTOP_BRIDGE_ERROR_CODES.playwrightUnsupported,
        message:
          "yupao_read_messages 当前依赖 Playwright 浏览器级连接，暂不支持 Desktop 内置浏览器模式；" +
          "为防止跨浏览器误操作，禁止静默切换到外部 Chrome。",
      });
    }

    ctx.logger.info(`Reading yupao messages (limit: ${input.limit ?? "all"})`);

    const ctxManager = getContextManager();
    const page = await ctxManager.getPage("yupao");

    const messages = await parseMessageList(page, input.limit);

    ctx.logger.info(`Found ${messages.length} messages`);
    return {
      messages: messages.map((m) => ({ ...m })),
      total: messages.length,
    };
  },
});
