import "./default-node-env.ts";
import { defineCommand, runMain } from "citty";
import chalk from "chalk";
import { emitPerfTrace, startPerfSpan } from "@roll-agent/runtime/perf-trace";
import { checkForUpdate, getCurrentVersion } from "./utils/update-checker.ts";
import { resolveLogLevelFromArgv, setLogLevel } from "./utils/output.ts";
import { getExecutionEnvironment } from "../execution-environment/index.ts";

emitPerfTrace("cli.index.ready");

const CLI_VERSION = getCurrentVersion();
let runningUpdate = false;
const commandExtension = import.meta.url.endsWith(".ts") ? "ts" : "js";

function loadMainCommand(commandName: string) {
  const span = startPerfSpan("cli.command.load", { command: commandName });
  // Validate the command selected by citty, not a raw argv slot that may hold global flags.
  // Help/version do not execute operations; doctor must be able to diagnose a broken install.
  if (commandName !== "doctor") getExecutionEnvironment();
  runningUpdate = commandName === "update";
  const specifier = new URL(`./commands/${commandName}.${commandExtension}`, import.meta.url).href;
  return import(specifier).then((m) => {
    span.end();
    return m.default;
  });
}

const main = defineCommand({
  meta: {
    name: "roll",
    version: CLI_VERSION,
    description: "花卷 Agent — 轻量级 Agent 编排系统",
  },
  args: {
    verbose: {
      type: "boolean",
      alias: "v",
      description: "输出调试日志",
      default: false,
    },
  },
  subCommands: {
    agent: () => loadMainCommand("agent"),
    run: () => loadMainCommand("run"),
    ask: () => loadMainCommand("ask"),
    chat: () => loadMainCommand("chat"),
    login: () => loadMainCommand("login"),
    logout: () => loadMainCommand("logout"),
    whoami: () => loadMainCommand("whoami"),
    auth: () => loadMainCommand("auth"),
    runtime: () => loadMainCommand("runtime"),
    schedule: () => loadMainCommand("schedule"),
    companion: () => loadMainCommand("companion"),
    config: () => loadMainCommand("config"),
    setup: () => loadMainCommand("setup"),
    skills: () => loadMainCommand("skills"),
    browser: () => loadMainCommand("browser"),
    ui: () => loadMainCommand("ui"),
    doctor: () => loadMainCommand("doctor"),
    update: () => loadMainCommand("update"),
  },
});

// 启动提示只读缓存，保证不阻塞 CLI 退出。
const updateCheckPromise = checkForUpdate({ allowNetwork: false }).catch(() => undefined);

setLogLevel(resolveLogLevelFromArgv(process.argv.slice(2)));

runMain(main).then(() => {
  updateCheckPromise
    .then((info) => {
      // The update command already reported fresh results, including any Node incompatibility.
      if (!runningUpdate && info?.hasUpdate) {
        console.error(
          `\n${chalk.yellow("⬆")} roll ${chalk.green(`v${info.latest}`)} available (current: v${info.current}). Run ${chalk.cyan("roll update")} to upgrade.`,
        );
      }
    })
    .catch(() => undefined);
});
