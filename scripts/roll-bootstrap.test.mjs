import assert from "node:assert/strict";
import test from "node:test";
import {
  formatUnsupportedNodeMessage,
  isSupportedNodeVersion,
  resolveCommandName,
  shouldEnableSqliteForCommand,
  shouldUseRuntimeServeBundle,
} from "../packages/core/bin/roll-bootstrap.mjs";

test("isSupportedNodeVersion 仅放行 Node.js >= 24 并返回清晰提示", () => {
  assert.equal(isSupportedNodeVersion("22.14.0"), false);
  assert.equal(isSupportedNodeVersion("23.11.0"), false);
  assert.equal(isSupportedNodeVersion("invalid"), false);
  assert.equal(isSupportedNodeVersion("24.0.0"), true);
  assert.equal(isSupportedNodeVersion("v24.18.0"), true);
  assert.equal(isSupportedNodeVersion("25.1.0"), true);

  const message = formatUnsupportedNodeMessage("22.14.0", "darwin");
  assert.match(message, /Node\.js >= 24\.0\.0/u);
  assert.match(message, /v22\.14\.0/u);
  assert.ok(message.includes("curl -fsSL https://roll.duliday.com/install.sh | sh"));
  assert.ok(
    formatUnsupportedNodeMessage("22.14.0", "win32").includes(
      "irm https://roll.duliday.com/install.ps1 | iex",
    ),
  );
});

test("Roll bootstrap 为所有会加载 scheduler runtime 的命令启用 node:sqlite", () => {
  for (const command of ["chat", "runtime", "schedule", "doctor", "update"]) {
    assert.equal(shouldEnableSqliteForCommand(command), true, command);
  }
  for (const command of [undefined, "agent", "config", "ui"]) {
    assert.equal(shouldEnableSqliteForCommand(command), false, command);
  }
});

test("resolveCommandName 跳过全局 flags 并返回首个命令", () => {
  assert.equal(resolveCommandName(["--no-color", "doctor", "--json"]), "doctor");
  assert.equal(resolveCommandName(["update", "--check"]), "update");
  assert.equal(resolveCommandName(["--help"]), undefined);
});

test("shouldUseRuntimeServeBundle 仅在标准 runtime serve --stdio 调用时命中并支持回退开关", () => {
  assert.equal(shouldUseRuntimeServeBundle(["runtime", "serve", "--stdio"], {}), true);
  assert.equal(
    shouldUseRuntimeServeBundle(
      ["runtime", "serve", "--stdio", "--config", "/tmp/roll.config.yaml", "-v"],
      {},
    ),
    true,
  );
  assert.equal(
    shouldUseRuntimeServeBundle(
      [
        "--verbose",
        "runtime",
        "serve",
        "--stdio=true",
        "--config=/tmp/roll.config.yaml",
        "--config-workspace=/tmp/ws",
      ],
      {},
    ),
    true,
  );

  // 回退场景：显式禁用、帮助/版本、缺 --stdio、未知 flag、缺值、其它子命令
  assert.equal(
    shouldUseRuntimeServeBundle(["runtime", "serve", "--stdio"], {
      ROLL_DISABLE_RUNTIME_BUNDLE: "1",
    }),
    false,
  );
  assert.equal(shouldUseRuntimeServeBundle(["runtime", "serve", "--help"], {}), false);
  assert.equal(shouldUseRuntimeServeBundle(["runtime", "serve", "--stdio", "-h"], {}), false);
  assert.equal(shouldUseRuntimeServeBundle(["runtime", "serve"], {}), false);
  assert.equal(shouldUseRuntimeServeBundle(["runtime", "serve", "--stdio=false"], {}), false);
  assert.equal(
    shouldUseRuntimeServeBundle(["runtime", "serve", "--stdio", "--no-stdio"], {}),
    false,
  );
  assert.equal(shouldUseRuntimeServeBundle(["runtime", "serve", "--stdio", "--config"], {}), false);
  assert.equal(
    shouldUseRuntimeServeBundle(["runtime", "serve", "--stdio", "--unknown"], {}),
    false,
  );
  assert.equal(shouldUseRuntimeServeBundle(["runtime", "migrate", "--stdio"], {}), false);
  assert.equal(shouldUseRuntimeServeBundle(["chat", "--server"], {}), false);
});
