import { defineCommand } from "citty";

const commandExtension = import.meta.url.endsWith(".ts") ? "ts" : "js";

function loadScheduleCommand(fileName: string) {
  const specifier = new URL(`./${fileName}.${commandExtension}`, import.meta.url).href;
  return import(specifier).then((m) => m.default);
}

export default defineCommand({
  meta: { description: "管理定时任务：按周期无人值守地运行一轮 chat" },
  subCommands: {
    add: () => loadScheduleCommand("schedule-add"),
    list: () => loadScheduleCommand("schedule-list"),
    show: () => loadScheduleCommand("schedule-show"),
    remove: () => loadScheduleCommand("schedule-remove"),
    pause: () => loadScheduleCommand("schedule-pause"),
    extend: () => loadScheduleCommand("schedule-extend"),
    resume: () => loadScheduleCommand("schedule-resume"),
    runs: () => loadScheduleCommand("schedule-runs"),
    inspect: () => loadScheduleCommand("schedule-inspect"),
    approvals: () => loadScheduleCommand("schedule-approvals"),
    approve: () => loadScheduleCommand("schedule-approve"),
    reject: () => loadScheduleCommand("schedule-reject"),
    "test-notification": () => loadScheduleCommand("schedule-test-notification"),
    cancel: () => loadScheduleCommand("schedule-cancel"),
    prune: () => loadScheduleCommand("schedule-prune"),
    exec: () => loadScheduleCommand("schedule-exec"),
    "run-now": () => loadScheduleCommand("schedule-run-now"),
    status: () => loadScheduleCommand("schedule-status"),
    setup: () => loadScheduleCommand("schedule-setup"),
    daemon: () => loadScheduleCommand("schedule-daemon"),
    service: () => loadScheduleCommand("schedule-service"),
  },
});
