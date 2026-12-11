import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getAgentEnv,
  getAgentEnvFromAgentsConfig,
  getMissingAgentEnvRuntimeIssues,
  inspectLlmConfigReadiness,
  inspectAgentEnvRequirements,
} from "./helpers.ts";
import { validateConfigText } from "./loader.ts";

describe("config/helpers", () => {
  it("should classify LLM readiness with provider, apiKey, and placeholder checks", () => {
    delete process.env.ROLL_TEST_MISSING_LLM_API_KEY;

    const ready = validateConfigText(
      `llm:
  default-provider: anthropic
  default-model: test
  providers:
    anthropic:
      api-key: live-key
agents:
  data-dir: /tmp/test
`,
      "/tmp/roll.config.yaml",
    );
    assert.equal(inspectLlmConfigReadiness(ready).status, "ready");

    const emptyKey = validateConfigText(
      `llm:
  default-provider: anthropic
  default-model: test
  providers:
    anthropic:
      api-key: "  "
agents:
  data-dir: /tmp/test
`,
      "/tmp/roll.config.yaml",
    );
    assert.equal(inspectLlmConfigReadiness(emptyKey).status, "missing-api-key");

    const placeholder = validateConfigText(
      `llm:
  default-provider: anthropic
  default-model: test
  providers:
    anthropic:
      api-key: \${ROLL_TEST_MISSING_LLM_API_KEY}
agents:
  data-dir: /tmp/test
`,
      "/tmp/roll.config.yaml",
    );
    assert.equal(inspectLlmConfigReadiness(placeholder).status, "unresolved-api-key");
    assert.equal(
      inspectLlmConfigReadiness(placeholder, { provider: "openai" }).status,
      "missing-provider",
    );

    const localNoAuth = validateConfigText(
      `llm:
  default-provider: anthropic
  default-model: test
  providers:
    lmstudio:
      base-url: http://127.0.0.1:1234/v1
agents:
  data-dir: /tmp/test
`,
      "/tmp/roll.config.yaml",
    );
    assert.equal(inspectLlmConfigReadiness(localNoAuth, { provider: "lmstudio" }).status, "ready");
    assert.equal(inspectLlmConfigReadiness(localNoAuth, { provider: "lmstudio" }).configured, true);

    const localUnresolvedPlaceholder = validateConfigText(
      `llm:
  default-provider: anthropic
  default-model: test
  providers:
    lmstudio:
      base-url: http://127.0.0.1:1234/v1
      api-key: \${ROLL_TEST_MISSING_LLM_API_KEY}
agents:
  data-dir: /tmp/test
`,
      "/tmp/roll.config.yaml",
    );
    assert.equal(
      inspectLlmConfigReadiness(localUnresolvedPlaceholder, { provider: "lmstudio" }).status,
      "unresolved-api-key",
    );
  });

  it("should ignore unresolved agents.env placeholders during readiness inspection", () => {
    const report = inspectAgentEnvRequirements(
      "placeholder-agent",
      {
        required: [{ name: "API_KEY" }],
        optional: [{ name: "MODEL_ID", default: "provider/default-model" }],
      },
      {
        placeholderAgent: {
          API_KEY: String.raw`\${MISSING_API_KEY}`,
        },
      },
    );

    if (!report) {
      assert.fail("expected readiness report");
    }
    assert.equal(report.items[0]?.source, "missing");
    assert.equal(report.items[1]?.source, "default");
    assert.deepEqual(
      report.missingRequired.map((item) => item.name),
      ["API_KEY"],
    );
  });

  it("should fall back to process.env when agents.env contains an unresolved placeholder", () => {
    const report = inspectAgentEnvRequirements(
      "placeholder-agent",
      {
        required: [{ name: "API_KEY" }],
      },
      {
        placeholderAgent: {
          API_KEY: String.raw`\${MISSING_API_KEY}`,
        },
      },
      { API_KEY: "shell-key" },
    );

    if (!report) {
      assert.fail("expected readiness report");
    }
    assert.equal(report.items[0]?.source, "process.env");
    assert.deepEqual(
      report.processEnvOnlyRequired.map((item) => item.name),
      ["API_KEY"],
    );
  });

  it("should not inject unresolved agents.env placeholders into runtime env", () => {
    const config = validateConfigText(
      `llm:
  default-provider: anthropic
  default-model: test
  providers: {}
agents:
  data-dir: /tmp/test
  env:
    placeholder-agent:
      API_KEY: \${MISSING_API_KEY}
      API_URL: https://example.com
`,
      "/tmp/roll.config.yaml",
    );

    assert.deepEqual(getAgentEnv(config, "placeholder-agent"), {
      API_URL: "https://example.com",
    });
  });

  it("should expose filtered runtime env from agents config only", () => {
    const config = validateConfigText(
      `llm:
  default-provider: anthropic
  default-model: test
  providers: {}
agents:
  data-dir: /tmp/test
  env:
    placeholder-agent:
      API_KEY: \${MISSING_API_KEY}
      API_URL: https://example.com
`,
      "/tmp/roll.config.yaml",
    );

    assert.deepEqual(getAgentEnvFromAgentsConfig(config.agents, "placeholder-agent"), {
      API_URL: "https://example.com",
    });
  });

  it("passes the configured TypeSafe key into browser-use Agent runtime", () => {
    const config = validateConfigText(
      `agents:\n  data-dir: /tmp/test\n  env:\n    browser-use-agent:\n      TYPESAFE_API_KEY: configured-test-key\n`,
      "/tmp/roll.config.yaml",
    );
    assert.equal(getAgentEnv(config, "browser-use-agent")?.TYPESAFE_API_KEY, "configured-test-key");
    assert.equal(getAgentEnv(config, "browser-use-agent")?.BROWSER_OPERATE_ENGINE, "sampling");
  });

  it("injects the configured operation engine even without browser instances", () => {
    const config = validateConfigText(
      `browser:\n  operate:\n    engine: jev\nagents:\n  data-dir: /tmp/test\n  env:\n    browser-use-agent:\n      BROWSER_OPERATE_ENGINE: sampling\n`,
      "/tmp/roll.config.yaml",
    );
    assert.equal(getAgentEnv(config, "browser-use-agent")?.BROWSER_OPERATE_ENGINE, "jev");
    assert.equal(getAgentEnv(config, "browser-use-agent")?.BROWSER_INSTANCES_JSON, undefined);
    assert.equal(getAgentEnv(config, "other-agent"), undefined);
  });

  it("should convert missing required env items into runtime issues", () => {
    const report = inspectAgentEnvRequirements(
      "placeholder-agent",
      {
        required: [
          {
            name: "API_KEY",
            purpose: "Provider API key",
          },
        ],
      },
      {},
    );

    assert.deepEqual(getMissingAgentEnvRuntimeIssues(report), [
      {
        category: "env",
        code: "missing_required_env",
        name: "API_KEY",
        message: "必填环境变量 API_KEY 未配置",
        purpose: "Provider API key",
      },
    ]);
  });
});
