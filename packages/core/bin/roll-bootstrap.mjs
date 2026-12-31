const SQLITE_COMMANDS = new Set(["chat", "runtime", "schedule", "doctor", "update"]);
export const MIN_NODE_MAJOR = 24;

export function isSupportedNodeVersion(version) {
  if (typeof version !== "string") {
    return false;
  }
  const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(version);
  if (!match) {
    return false;
  }
  return Number(match[1]) >= MIN_NODE_MAJOR;
}

export function formatUnsupportedNodeMessage(version, platform = process.platform) {
  const current =
    typeof version === "string" && version.length > 0
      ? `v${version.replace(/^v/u, "")}`
      : "未知版本";
  const installer =
    platform === "win32"
      ? "irm https://roll.duliday.com/install.ps1 | iex"
      : "curl -fsSL https://roll.duliday.com/install.sh | sh";
  return [
    `roll 需要 Node.js >= ${String(MIN_NODE_MAJOR)}.0.0（当前 ${current}）。`,
    "推荐使用官方独立发行包（无需预装 Node.js）：",
    `  ${installer}`,
    `或升级 Node.js 至 ${String(MIN_NODE_MAJOR)} LTS 或更高版本后重试。`,
  ].join("\n");
}

export function resolveCommandName(argv) {
  return argv.find((arg) => !arg.startsWith("-"));
}

export function shouldEnableSqliteForCommand(commandName) {
  return commandName !== undefined && SQLITE_COMMANDS.has(commandName);
}

function consumeOptionValue(argv, index, flag) {
  const token = argv[index];
  if (token === undefined) {
    return -1;
  }
  if (token.startsWith(`${flag}=`)) {
    return index;
  }
  if (token === flag) {
    return index + 1 < argv.length ? index + 1 : -1;
  }
  return -2;
}

/**
 * Conservatively detect whether argv targets `roll runtime serve --stdio` with only
 * supported runtime-serve flags so `bin/roll.js` can bypass citty and load the bundled entrypoint.
 * Any help/version/unknown flag falls back to the standard CLI entrypoint.
 */
export function shouldUseRuntimeServeBundle(argv, env = process.env) {
  if (env.ROLL_DISABLE_RUNTIME_BUNDLE === "1") {
    return false;
  }

  const positionals = [];
  let stdio = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) {
      continue;
    }
    if (token === "--stdio" || token === "--stdio=true") {
      stdio = true;
      continue;
    }
    if (token === "--no-stdio" || token === "--stdio=false") {
      stdio = false;
      continue;
    }
    if (token === "--verbose" || token === "-v") {
      continue;
    }
    const configNext = consumeOptionValue(argv, index, "--config");
    if (configNext === -1) {
      return false;
    }
    if (configNext >= 0) {
      index = configNext;
      continue;
    }
    const workspaceNext = consumeOptionValue(argv, index, "--config-workspace");
    if (workspaceNext === -1) {
      return false;
    }
    if (workspaceNext >= 0) {
      index = workspaceNext;
      continue;
    }
    if (token.startsWith("-")) {
      return false;
    }
    positionals.push(token);
  }

  return (
    stdio && positionals.length === 2 && positionals[0] === "runtime" && positionals[1] === "serve"
  );
}
