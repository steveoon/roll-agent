import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import type { RegisteredAgent } from "../types/agent.ts";
import { buildRollConfigCatalog, type ConfigCatalogNode } from "./catalog.ts";
import { DEFAULT_LLM_MODELS, LLM_PROVIDER_OPTIONS } from "./defaults.ts";
import { findConfigGuidance, listConfigGuidanceEntries } from "./guidance.ts";

function findNode(root: ConfigCatalogNode, path: readonly string[]): ConfigCatalogNode {
  let current = root;
  for (const segment of path) {
    if (current.kind === "object") {
      const child = current.fields[segment];
      assert.ok(child, `missing catalog node ${path.join(".")}`);
      current = child;
      continue;
    }
    if (current.kind === "record" && segment === "*") {
      current = current.value;
      continue;
    }
    if (current.kind === "array" && segment === "*") {
      current = current.item;
      continue;
    }
    assert.fail(`cannot traverse ${segment} through ${current.kind}`);
  }
  return current;
}

it("exposes Fast as an opt-in Runtime switch with subscription usage guidance", () => {
  const node = findNode(buildRollConfigCatalog().root, ["runtime", "fastMode"]);
  assert.equal(node.kind, "boolean");
  assert.equal(node.widget, "switch");
  assert.equal(node.defaultValue, false);
  const guidance = findConfigGuidance("runtime.fast-mode");
  assert.match(guidance?.purpose ?? "", /额度/);
});

function makeAgent(): RegisteredAgent {
  return {
    skill: {
      name: "browser-use-agent",
      description: "Browser automation",
      metadata: {},
      env: {
        required: [
          { name: "REPLY_AUTHORITY_TOKEN", purpose: "Authenticate replies" },
          { name: "BROWSER_INSTANCES_JSON", purpose: "Derived browser declarations" },
        ],
        optional: [
          { name: "TYPESAFE_API_KEY", purpose: "Jev decisions", secret: true },
          {
            name: "BROWSER_OPERATE_ENGINE",
            purpose: "Derived operation engine",
            secret: false,
            configurable: false,
            sourcePath: ["browser", "operate", "engine"],
          },
          {
            name: "REPLY_AUTHORITY_URL",
            example: "https://example.test",
            secret: false,
          },
          { name: "ENABLE_TRACE", default: "false", secret: false },
        ],
      },
    },
    transport: { type: "streamable-http", endpoint: "http://127.0.0.1:3100/mcp" },
    runtime: {
      ownership: "core-managed",
      start: { command: "node", args: ["dist/index.js"] },
      endpoint: { path: "/mcp", port: 3100 },
    },
    installPath: "/tmp/browser-use-agent",
    registeredAt: "2026-07-14T00:00:00.000Z",
    status: "idle",
  };
}

describe("buildRollConfigCatalog", () => {
  it("provides complete human guidance for every Roll config leaf", () => {
    const catalog = buildRollConfigCatalog();
    const leaves: ConfigCatalogNode[] = [];
    const visit = (node: ConfigCatalogNode): void => {
      if (node.kind === "object") {
        Object.values(node.fields).forEach(visit);
        return;
      }
      if (node.kind === "record") {
        visit(node.value);
        return;
      }
      if (node.kind === "array") {
        visit(node.item);
        return;
      }
      leaves.push(node);
    };
    visit(catalog.root);

    assert.equal(leaves.length, 82);
    const retentionMaxAgeDays = leaves.find(
      (leaf) => leaf.path.join(".") === "scheduler.retention.maxAgeDays",
    );
    assert.ok(retentionMaxAgeDays);
    assert.equal(retentionMaxAgeDays.kind, "number");
    const retentionMaxThreads = leaves.find(
      (leaf) => leaf.path.join(".") === "scheduler.retention.maxThreadsPerSchedule",
    );
    assert.ok(retentionMaxThreads);
    assert.equal(retentionMaxThreads.kind, "number");
    const onComplete = leaves.find(
      (leaf) => leaf.path.join(".") === "scheduler.notifications.onComplete",
    );
    assert.ok(onComplete);
    assert.equal(onComplete.kind, "boolean");
    const webhookSecret = leaves.find(
      (leaf) => leaf.path.join(".") === "scheduler.notifications.webhookSecret",
    );
    assert.ok(webhookSecret);
    assert.equal(webhookSecret.secret, true);
    assert.equal(webhookSecret.widget, "password");
    for (const leaf of leaves) {
      const path = leaf.path.join(".");
      const guidance = findConfigGuidance(path);
      assert.ok(guidance, `missing guidance for ${path}`);
      assert.ok(guidance.title.trim().length > 0, `missing title for ${path}`);
      assert.match(guidance.title, /\p{Script=Han}/u, `title should explain ${path} in Chinese`);
      assert.ok(guidance.purpose.trim().length > 0, `missing purpose for ${path}`);
      assert.ok(guidance.defaultBehavior?.trim().length, `missing default behavior for ${path}`);
      assert.equal(leaf.title, guidance.title);
      assert.equal(leaf.description, guidance.purpose);
      assert.equal(leaf.defaultBehavior, guidance.defaultBehavior);
    }

    for (const guidance of listConfigGuidanceEntries()) {
      const example = guidance.example;
      assert.ok(example, `missing YAML example for ${guidance.path}`);
      assert.doesNotThrow(() => parseYaml(example), `invalid YAML example for ${guidance.path}`);
    }

    assert.equal(
      findConfigGuidance("runtime.approval.overrides.browser-use-agent.zhipin_send_prepared_reply")
        ?.path,
      "runtime.approval.overrides.<tool>",
    );
  });

  it("derives nested form nodes, defaults, widgets and guidance from the config schema", () => {
    const catalog = buildRollConfigCatalog();

    const screenMode = findNode(catalog.root, ["chat", "screenMode"]);
    assert.equal(screenMode.kind, "enum");
    assert.equal(screenMode.defaultValue, "auto");
    assert.equal(screenMode.persistedRequired, false);
    if (screenMode.kind === "enum") {
      assert.deepEqual(screenMode.options, ["auto", "fullscreen", "inline"]);
    }

    const theme = findNode(catalog.root, ["chat", "theme"]);
    assert.equal(theme.kind, "enum");
    assert.equal(theme.defaultValue, "dark");
    assert.equal(theme.persistedRequired, false);
    assert.deepEqual(theme.options, ["dark", "light", "terminal"]);

    const chatAutoApprove = findNode(catalog.root, ["chat", "autoApprove"]);
    assert.equal(chatAutoApprove.kind, "boolean");
    assert.equal(chatAutoApprove.widget, "switch");
    assert.equal(chatAutoApprove.defaultValue, false);
    assert.equal(chatAutoApprove.persistedRequired, false);

    const timeout = findNode(catalog.root, ["runtime", "turnTimeoutMs"]);
    assert.equal(timeout.kind, "number");
    assert.equal(timeout.widget, "duration");
    assert.equal(timeout.defaultValue, 300_000);
    assert.equal(timeout.persistedRequired, false);
    assert.equal(timeout.kind, "number");
    if (timeout.kind === "number") {
      assert.deepEqual(timeout.constraints, {
        minimum: 10_000,
        exclusiveMinimum: false,
        exclusiveMaximum: false,
        integer: true,
      });
    }

    const threshold = findNode(catalog.root, ["runtime", "compaction", "threshold"]);
    assert.equal(threshold.kind, "number");
    if (threshold.kind === "number") {
      assert.deepEqual(threshold.constraints, {
        minimum: 0.1,
        maximum: 0.95,
        exclusiveMinimum: false,
        exclusiveMaximum: false,
        integer: false,
      });
    }

    const compactionTimeout = findNode(catalog.root, ["runtime", "compaction", "timeoutMs"]);
    assert.equal(compactionTimeout.kind, "number");
    assert.equal(compactionTimeout.widget, "duration");
    assert.equal(compactionTimeout.defaultValue, 120_000);
    if (compactionTimeout.kind === "number") {
      assert.deepEqual(compactionTimeout.constraints, {
        minimum: 10_000,
        maximum: 600_000,
        exclusiveMinimum: false,
        exclusiveMaximum: false,
        integer: true,
      });
    }

    const agentBootstrapTimeout = findNode(catalog.root, [
      "runtime",
      "agentBootstrap",
      "timeoutMs",
    ]);
    assert.equal(agentBootstrapTimeout.kind, "number");
    assert.equal(agentBootstrapTimeout.widget, "duration");
    assert.equal(agentBootstrapTimeout.defaultValue, 60_000);
    if (agentBootstrapTimeout.kind === "number") {
      assert.deepEqual(agentBootstrapTimeout.constraints, {
        minimum: 5_000,
        maximum: 300_000,
        exclusiveMinimum: false,
        exclusiveMaximum: false,
        integer: true,
      });
    }

    const compactionThinking = findNode(catalog.root, ["runtime", "compaction", "thinkingLevel"]);
    assert.equal(compactionThinking.kind, "enum");
    assert.equal(compactionThinking.defaultValue, undefined);
    assert.equal(compactionThinking.persistedRequired, false);
    assert.match(compactionThinking.defaultBehavior ?? "", /继承 `runtime\.thinking-level`/u);
    if (compactionThinking.kind === "enum") {
      assert.deepEqual(compactionThinking.options, [
        "off",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
    }

    const compactionOutput = findNode(catalog.root, ["runtime", "compaction", "maxOutputTokens"]);
    assert.equal(compactionOutput.kind, "number");
    assert.equal(compactionOutput.defaultValue, 8_192);
    if (compactionOutput.kind === "number") {
      assert.deepEqual(compactionOutput.constraints, {
        minimum: 2_048,
        maximum: 32_768,
        exclusiveMinimum: false,
        exclusiveMaximum: false,
        integer: true,
      });
    }

    const width = findNode(catalog.root, ["browser", "instances", "*", "windowBounds", "width"]);
    assert.equal(width.kind, "number");
    if (width.kind === "number") {
      assert.deepEqual(width.constraints, {
        minimum: 0,
        exclusiveMinimum: true,
        exclusiveMaximum: false,
        integer: true,
      });
    }

    const cdpPort = findNode(catalog.root, ["browser", "instances", "*", "cdpPort"]);
    assert.equal(cdpPort.kind, "number");
    if (cdpPort.kind === "number") {
      assert.equal(cdpPort.constraints.maximum, 65_535);
      assert.equal(cdpPort.constraints.integer, true);
    }

    const approval = findNode(catalog.root, ["runtime", "approval", "default"]);
    assert.equal(approval.kind, "enum");
    if (approval.kind === "enum") {
      assert.deepEqual(approval.options, ["guarded", "auto", "deny"]);
    }

    const skillDirs = findNode(catalog.root, ["skills", "dirs"]);
    assert.equal(skillDirs.kind, "array");
    assert.equal(skillDirs.widget, "string-list");
    assert.match(skillDirs.description ?? "", /标准范围之外/u);

    const browserMode = findNode(catalog.root, ["browser", "instances", "*", "mode"]);
    assert.equal(browserMode.defaultValue, "managed-cdp");
    assert.equal(browserMode.persistedRequired, false);

    const browserDataDir = findNode(catalog.root, ["browser", "instances", "*", "userDataDir"]);
    assert.equal(browserDataDir.defaultValue, undefined);
    assert.equal(browserDataDir.persistedRequired, true);
  });

  it("offers the supported LLM provider names as record keys and select options", () => {
    const catalog = buildRollConfigCatalog();

    const providers = findNode(catalog.root, ["llm", "providers"]);
    assert.ok(providers.kind === "record");
    assert.deepEqual(
      providers.keyOptions?.map((option) => option.value),
      [...LLM_PROVIDER_OPTIONS, "lmstudio"],
    );
    const google = providers.keyOptions?.find((option) => option.value === "google");
    assert.equal(google?.label, "Google Gemini");
    assert.equal(google?.hint, `默认模型 ${DEFAULT_LLM_MODELS.google}`);

    const defaultProvider = findNode(catalog.root, ["llm", "defaultProvider"]);
    assert.ok(defaultProvider.kind === "enum");
    assert.equal(defaultProvider.widget, "select");
    assert.deepEqual(defaultProvider.options, [...LLM_PROVIDER_OPTIONS, "lmstudio"]);
    assert.equal(defaultProvider.defaultValue, "anthropic");

    const runtimeProvider = findNode(catalog.root, ["runtime", "provider"]);
    assert.ok(runtimeProvider.kind === "enum");
    assert.deepEqual(runtimeProvider.options, [...LLM_PROVIDER_OPTIONS, "lmstudio", "chatgpt"]);

    const approvalOverrides = findNode(catalog.root, ["runtime", "approval", "overrides"]);
    assert.ok(approvalOverrides.kind === "record");
    assert.equal(approvalOverrides.keyOptions, undefined);
    assert.deepEqual(
      approvalOverrides.keySuggestions?.map((option) => option.value),
      [
        "roll.bash",
        "roll.powershell",
        "roll.exec_command",
        "roll.edit_file",
        "roll.write_file",
        "roll.verify_file",
        "roll.schedule_create",
        "roll.schedule_extend",
      ],
    );
  });

  it("exposes provider model lists as string-list fields with guidance", () => {
    const catalog = buildRollConfigCatalog();
    const models = findNode(catalog.root, ["llm", "providers", "*", "models"]);
    assert.equal(models.kind, "array");
    assert.equal(models.widget, "string-list");
    assert.match(models.description ?? "", /\/model/u);
  });

  it("represents dynamic record keys without flattening dotted names", () => {
    const catalog = buildRollConfigCatalog();

    const providerKey = findNode(catalog.root, ["llm", "providers", "*", "apiKey"]);
    assert.equal(providerKey.kind, "string");
    assert.equal(providerKey.secret, true);
    assert.equal(providerKey.widget, "password");
    assert.match(providerKey.description ?? "", /API key/u);

    const approvalOverride = findNode(catalog.root, ["runtime", "approval", "overrides", "*"]);
    assert.equal(approvalOverride.kind, "enum");

    const cdpUrl = findNode(catalog.root, ["browser", "instances", "*", "cdpUrl"]);
    assert.equal(cdpUrl.kind, "string");
    assert.equal(cdpUrl.secret, true);
    assert.equal(cdpUrl.widget, "password");
  });

  it("labels the browser operation engine in the configuration UI catalog", () => {
    const node = findNode(buildRollConfigCatalog().root, ["browser", "operate", "engine"]);
    assert.equal(node.kind, "enum");
    assert.deepEqual(node.options, ["sampling", "jev"]);
    assert.equal(node.defaultValue, "sampling");
    assert.deepEqual(node.optionLabels, {
      sampling: "标准模式（默认）",
      jev: "快速模式",
    });
  });

  it("marks scheduler.dataDir as the only read-only web form field", () => {
    const catalog = buildRollConfigCatalog();

    const dataDir = findNode(catalog.root, ["scheduler", "dataDir"]);
    assert.equal(dataDir.readOnly, true);

    const readOnlyPaths: string[] = [];
    const visit = (node: ConfigCatalogNode): void => {
      if (node.readOnly) {
        readOnlyPaths.push(node.path.join("."));
      }
      if (node.kind === "object") {
        Object.values(node.fields).forEach(visit);
        return;
      }
      if (node.kind === "record") {
        visit(node.value);
        return;
      }
      if (node.kind === "array") {
        visit(node.item);
      }
    };
    visit(catalog.root);
    assert.deepEqual(readOnlyPaths, ["scheduler.dataDir"]);
  });

  it("derives agent environment fields and marks generated values as read-only", () => {
    const catalog = buildRollConfigCatalog([makeAgent()]);
    const agent = catalog.agents[0];
    assert.ok(agent);
    assert.equal(agent.ownership, "core-managed");

    const token = agent.fields.find((field) => field.name === "REPLY_AUTHORITY_TOKEN");
    assert.ok(token);
    assert.equal(token.required, true);
    assert.equal(token.secret, true);
    assert.equal(token.widget, "password");
    assert.equal(token.secret, true, "legacy declarations fail closed when secret is omitted");

    const url = agent.fields.find((field) => field.name === "REPLY_AUTHORITY_URL");
    assert.ok(url);
    assert.equal(url.type, "url");
    assert.equal(url.widget, "url");

    const typesafeKey = agent.fields.find((field) => field.name === "TYPESAFE_API_KEY");
    assert.ok(typesafeKey);
    assert.equal(typesafeKey.configurable, true);
    assert.equal(typesafeKey.widget, "password");

    const derived = agent.fields.find((field) => field.name === "BROWSER_INSTANCES_JSON");
    assert.ok(derived);
    assert.equal(derived.configurable, false);
    assert.deepEqual(derived.sourcePath, ["browser", "instances"]);

    const operationEngine = agent.fields.find((field) => field.name === "BROWSER_OPERATE_ENGINE");
    assert.ok(operationEngine);
    assert.equal(operationEngine.configurable, false);
    assert.deepEqual(operationEngine.sourcePath, ["browser", "operate", "engine"]);
  });
});
