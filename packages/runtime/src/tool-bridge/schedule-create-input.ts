import { z } from "zod";
import type { ScheduleToolCreateRequest } from "../host-contracts/schedule-tools.ts";
import { calendarScheduleSchema, timeZoneSchema } from "../scheduler/calendar.ts";
import {
  SCHEDULE_TOOL_GRANT_LIMITS,
  SCHEDULE_TOOL_GRANT_MODES,
  scheduleToolGrantPatternSchema,
} from "../scheduler/tool-grants.ts";
import { SCHEDULE_COMPLETION_NOTIFICATION_MODES } from "../scheduler/types.ts";

const interval = z
  .object({
    kind: z.literal("interval"),
    every: z
      .string()
      .trim()
      .min(1)
      .describe("两轮间隔，如 1m、30m（60s..365d）；用户未指定时先询问，不能猜测"),
  })
  .strict();
const daily = calendarScheduleSchema.options[0].omit({ frequency: true }).extend({
  kind: z.literal("daily"),
  timeZone: timeZoneSchema.nullable().describe("IANA 时区；null 使用并保存运行 Roll 的机器时区"),
});
const weekly = calendarScheduleSchema.options[1].omit({ frequency: true }).extend({
  kind: z.literal("weekly"),
  timeZone: daily.shape.timeZone,
});

const scheduleCreateToolGrantsSchema = z
  .object({
    allowTools: z
      .array(scheduleToolGrantPatternSchema)
      .max(SCHEDULE_TOOL_GRANT_LIMITS.maxAllowTools)
      .describe(
        '本任务运行时免确认调用的工具或 Agent 通配列表，如 ["ruyi-agent.*"]、["browser-use-agent.zhipin_say_hello"]；不允许全局 "*"；破坏性操作与全局 deny 仍会拦截',
      ),
    allowReadPaths: z
      .array(z.string().trim().min(1).max(SCHEDULE_TOOL_GRANT_LIMITS.maxPathChars))
      .max(SCHEDULE_TOOL_GRANT_LIMITS.maxAllowReadPaths)
      .nullable()
      .describe("允许本任务只读访问的工作区外绝对路径前缀列表；null 表示不开放工作区外路径"),
    allowSafeShell: z
      .boolean()
      .nullable()
      .describe(
        "是否允许本任务在工作区内免确认执行非危险 Shell 命令（如 osascript 通知、查询脚本）；危险命令与越界命令仍会拦截；null 默认 false",
      ),
  })
  .strict();

/** Provider strict mode requires every property; null represents only declared defaults. */
export const scheduleCreateInputSchema = z
  .object({
    name: z.string().trim().min(1).max(120).describe("任务名称"),
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .describe("每轮执行的工作；不要把触发时间或停止条件只写在 prompt 中"),
    recurrence: z
      .discriminatedUnion("kind", [interval, daily, weekly])
      .describe(
        "重复规则：interval=固定间隔，daily=每天，weekly=每周。今天/明天某时只指定 startAt，不代表 daily。缺少两轮间隔时先询问用户",
      ),
    startAt: z
      .string()
      .trim()
      .min(1)
      .nullable()
      .describe(
        "未来开始时间 YYYY-MM-DDTHH:mm 或带偏移 ISO；null 不指定。interval 首轮在此时执行，daily/weekly 在此时起找匹配日期；不是重复规则",
      ),
    cwd: z.string().nullable().describe("执行工作目录；null 使用当前会话目录"),
    rounds: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .nullable()
      .describe("总自动轮数；null 不限。失败、取消、空结果占轮数；同轮重试和手动运行不额外计数"),
    maxRun: z.string().nullable().describe("单轮时长上限，如 1h（60s..24h）；null 使用默认 1 小时"),
    notifyOnComplete: z
      .enum([
        SCHEDULE_COMPLETION_NOTIFICATION_MODES.inherit,
        SCHEDULE_COMPLETION_NOTIFICATION_MODES.on,
        SCHEDULE_COMPLETION_NOTIFICATION_MODES.off,
      ])
      .nullable()
      .describe("自动轮次完成后是否通知：inherit=跟随全局，on=开启，off=关闭；null 默认 inherit"),
    toolGrants: scheduleCreateToolGrantsSchema
      .nullable()
      .describe(
        "声明本任务运行时免确认的非破坏性工具、只读外部路径或工作区内安全 Shell。创建任务时遵循当前审批策略。填 null 表示仅继承全局策略。",
      ),
  })
  .strict();

export function toScheduleCreateRequest(
  input: z.output<typeof scheduleCreateInputSchema>,
): ScheduleToolCreateRequest {
  const { recurrence, startAt, cwd, rounds, maxRun, notifyOnComplete, toolGrants, name, prompt } =
    input;
  const normalizedGrants =
    toolGrants === null
      ? undefined
      : {
          mode: SCHEDULE_TOOL_GRANT_MODES.grants,
          allowTools: toolGrants.allowTools,
          ...(toolGrants.allowReadPaths !== null && toolGrants.allowReadPaths.length > 0
            ? { allowReadPaths: toolGrants.allowReadPaths }
            : {}),
          ...(toolGrants.allowSafeShell === true ? { allowSafeShell: true } : {}),
        };
  const common = {
    name,
    prompt,
    ...(startAt === null ? {} : { startAt }),
    ...(cwd === null ? {} : { cwd }),
    ...(rounds === null ? {} : { rounds }),
    ...(maxRun === null ? {} : { maxRun }),
    ...(notifyOnComplete === null ? {} : { notifyOnComplete }),
    ...(normalizedGrants === undefined ? {} : { toolGrants: normalizedGrants }),
  };
  if (recurrence.kind === "interval") return { ...common, every: recurrence.every };
  const calendar = {
    time: recurrence.time,
    ...(recurrence.timeZone === null ? {} : { timeZone: recurrence.timeZone }),
  };
  return {
    ...common,
    calendar:
      recurrence.kind === "daily"
        ? { frequency: "daily", ...calendar }
        : { frequency: "weekly", ...calendar, weekdays: recurrence.weekdays },
  };
}
