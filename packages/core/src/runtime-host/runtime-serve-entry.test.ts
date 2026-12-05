import assert from "node:assert/strict";
import test from "node:test";
import { parseRuntimeServeArgv } from "./runtime-serve-entry.ts";

test("parseRuntimeServeArgv 正确解析合法的 runtime serve 参数组合", () => {
  assert.deepEqual(parseRuntimeServeArgv(["runtime", "serve", "--stdio"]), {
    stdio: true,
  });
  assert.deepEqual(
    parseRuntimeServeArgv([
      "-v",
      "runtime",
      "serve",
      "--stdio",
      "--config",
      "/tmp/roll.config.yaml",
      "--config-workspace=/tmp/workspace",
    ]),
    {
      stdio: true,
      config: "/tmp/roll.config.yaml",
      configWorkspace: "/tmp/workspace",
    },
  );
  assert.deepEqual(parseRuntimeServeArgv(["runtime", "serve"]), {
    stdio: false,
  });
});

test("parseRuntimeServeArgv 拒绝未知 flag、帮助 flag 或缺失值以便回退 citty", () => {
  assert.equal(parseRuntimeServeArgv(["runtime", "serve", "--help"]), undefined);
  assert.equal(parseRuntimeServeArgv(["runtime", "serve", "--stdio", "--config"]), undefined);
  assert.equal(parseRuntimeServeArgv(["runtime", "serve", "--stdio", "--unknown-flag"]), undefined);
  assert.equal(parseRuntimeServeArgv(["runtime", "migrate", "--stdio"]), undefined);
});
