import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { parse as parseYaml } from "yaml";
import {
  runConfigSetup,
  setupAgentEnv,
  setupBash,
  setupInstall,
  setupLlm,
  setupShell,
} from "./config-setup.ts";
import { explainConfig } from "./config-explain.ts";
import { findConfigGuidance } from "../../config/guidance.ts";
import { DEFAULT_CONFIG } from "../../config/defaults.ts";
import { ConfigRevisionConflictError } from "../../config/document-store.ts";
import { AgentStore } from "../../registry/store.ts";
import { createDefaultRuntimeForTransport, type RegisteredAgent } from "../../types/agent.ts";
import {
  ConfigSetupCancelledError,
  type ConfigPromptAdapter,
  type PromptOption,
} from "./config-prompts.ts";

class FakePrompts implements ConfigPromptAdapter {
  readonly messages: string[] = [];
  private readonly selectValues: string[];
  private readonly textValues: string[];
  private readonly passwordValues: string[];
  private readonly confirmValues: boolean[];

  constructor(options: {
    readonly select?: readonly string[];
    readonly text?: readonly string[];
    readonly password?: readonly string[];
    readonly confirm?: readonly boolean[];
  }) {
    this.selectValues = [...(options.select ?? [])];
    this.textValues = [...(options.text ?? [])];
    this.passwordValues = [...(options.password ?? [])];
    this.confirmValues = [...(options.confirm ?? [])];
  }

  intro(title: string): void {
    this.messages.push(title);
  }

  outro(message: string): void {
    this.messages.push(message);
  }

  info(message: string): void {
    this.messages.push(message);
  }

  warn(message: string): void {
    this.messages.push(message);
  }

  async select<Value extends string>(options: {
    readonly message: string;
    readonly options: readonly PromptOption<Value>[];
    readonly initialValue?: Value;
  }): Promise<Value> {
    this.messages.push(options.message);
    const value = this.selectValues.shift() ?? options.initialValue ?? options.options[0]?.value;
    if (value === undefined) {
      throw new Error(`missing fake select value for ${options.message}`);
    }
    return value as Value;
  }

  async text(options: {
    readonly message: string;
    readonly placeholder?: string;
    readonly defaultValue?: string;
    readonly initialValue?: string;
    readonly required?: boolean;
    readonly validate?: (value: string) => string | undefined;
  }): Promise<string> {
    this.messages.push(options.message);
    const value = this.textValues.shift() ?? options.defaultValue ?? "";
    if (options.required && value.trim().length === 0) {
      throw new Error("此项不能为空");
    }
    const issue = options.validate?.(value);
    if (issue) {
      throw new Error(issue);
    }
    return value;
  }

  async password(options: {
    readonly message: string;
    readonly required?: boolean;
    readonly validate?: (value: string) => string | undefined;
  }): Promise<string> {
    this.messages.push(options.message);
    const value = this.passwordValues.shift() ?? "";
    if (options.required && value.trim().length === 0) {
      throw new Error("此项不能为空");
    }
    const issue = options.validate?.(value);
    if (issue) {
      throw new Error(issue);
    }
    return value;
  }

  async confirm(options: {
    readonly message: string;
    readonly initialValue?: boolean;
  }): Promise<boolean> {
    this.messages.push(options.message);
    return this.confirmValues.shift() ?? options.initialValue ?? false;
  }

  async multiselect<Value extends string>(options: {
    readonly message: string;
    readonly options: readonly PromptOption<Value>[];
    readonly initialValues?: readonly Value[];
    readonly required?: boolean;
  }): Promise<readonly Value[]> {
    this.messages.push(options.message);
    return options.initialValues ?? [];
  }
}

class CancelPrompts extends FakePrompts {
  async select<Value extends string>(): Promise<Value> {
    throw new ConfigSetupCancelledError();
  }
}

class TextCallbackPrompts extends FakePrompts {
  private callbackPending = true;
  private readonly onText: () => void;

  constructor(options: ConstructorParameters<typeof FakePrompts>[0], onText: () => void) {
    super(options);
    this.onText = onText;
  }

  override async text(options: Parameters<ConfigPromptAdapter["text"]>[0]): Promise<string> {
    const value = await super.text(options);
    if (this.callbackPending) {
      this.callbackPending = false;
      this.onText();
    }
    return value;
  }
}

function makeTmpDir(): string {
  const dir = resolve(tmpdir(), `roll-config-setup-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function readConfig(path: string): Record<string, unknown> {
  return parseYaml(readFileSync(resolve(path, "roll.config.yaml"), "utf-8")) as Record<
    string,
    unknown
  >;
}

function makeAgent(name: string): RegisteredAgent {
  const transport = { type: "stdio", command: "node" } as const;
  return {
    skill: {
      name,
      description: `${name} description`,
      metadata: {},
      env: {
        required: [
          {
            name: "API_URL",
            purpose: "Upstream API base URL",
            example: "https://api.example.com",
            secret: false,
          },
          {
            name: "API_TOKEN",
            purpose: "Secret API token",
            example: "token_xxx",
            secret: true,
          },
        ],
        optional: [{ name: "TIMEOUT_MS", default: "30000", example: "30000", secret: false }],
      },
    },
    transport,
    runtime: createDefaultRuntimeForTransport(transport),
    installPath: `/tmp/${name}`,
    registeredAt: new Date().toISOString(),
    status: "idle",
  };
}

describe("config setup", () => {
  let cwd: string;
  let previousCwd: string;
  let homeDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  const restoreEnv = (name: string, value: string | undefined): void => {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  };

  beforeEach(() => {
    previousCwd = process.cwd();
    previousHome = process.env["HOME"];
    previousUserProfile = process.env["USERPROFILE"];
    cwd = makeTmpDir();
    homeDir = makeTmpDir();
    process.chdir(cwd);
    process.env["HOME"] = homeDir;
    process.env["USERPROFILE"] = homeDir;
  });

  afterEach(() => {
    process.chdir(previousCwd);
    restoreEnv("HOME", previousHome);
    restoreEnv("USERPROFILE", previousUserProfile);
    rmSync(cwd, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("writes LLM provider config from prompts", async () => {
    await runConfigSetup(
      "llm",
      undefined,
      new FakePrompts({
        select: ["openai"],
        text: ["gpt-4.1", "https://gateway.example.com/v1"],
        password: ["sk-test"],
      }),
    );

    const config = readConfig(homeDir);
    assert.deepEqual(config["llm"], {
      "default-provider": "openai",
      "default-model": "gpt-4.1",
      providers: {
        openai: {
          "api-key": "sk-test",
          "base-url": "https://gateway.example.com/v1",
        },
      },
    });
  });

  it("allows setup to repair an invalid target section when no migration is pending", async () => {
    writeFileSync(resolve(cwd, "roll.config.yaml"), "llm: null\n", "utf-8");

    await setupLlm(
      new FakePrompts({
        select: ["openai"],
        text: ["gpt-4.1", ""],
        password: ["$" + "{OPENAI_API_KEY}"],
      }),
    );

    assert.deepEqual(readConfig(cwd)["llm"], {
      "default-provider": "openai",
      "default-model": "gpt-4.1",
      providers: { openai: { "api-key": "$" + "{OPENAI_API_KEY}" } },
    });
  });

  it("rejects a concurrent change to a touched secret path without exposing or overwriting it", async () => {
    const configPath = resolve(cwd, "roll.config.yaml");
    const initial = `llm:
  default-provider: openai
  default-model: gpt-initial
  providers:
    openai:
      api-key: initial-secret
`;
    const externallyUpdated = initial.replace("initial-secret", "external-secret");
    writeFileSync(configPath, initial, "utf-8");
    const prompts = new TextCallbackPrompts(
      {
        select: ["openai"],
        text: ["gpt-wizard", ""],
        password: ["wizard-secret"],
      },
      () => writeFileSync(configPath, externallyUpdated, "utf-8"),
    );

    await assert.rejects(setupLlm(prompts), ConfigRevisionConflictError);

    assert.equal(readFileSync(configPath, "utf-8"), externallyUpdated);
    assert.equal(
      readdirSync(cwd).filter((entry) => entry.startsWith("roll.config.yaml.bak.")).length,
      0,
    );
  });

  it("fails before business prompts when a known config migration is pending", async () => {
    const configPath = resolve(cwd, "roll.config.yaml");
    const raw = `runtime:
  bash:
    enabled: true
    autoApproveSafe: true
  shell:
    enabled: true
    auto-approve-safe: true
`;
    writeFileSync(configPath, raw, "utf-8");

    const directSetups: ReadonlyArray<{
      readonly name: string;
      readonly run: (prompts: ConfigPromptAdapter) => Promise<string>;
    }> = [
      { name: "llm", run: setupLlm },
      { name: "install", run: setupInstall },
      { name: "agent", run: (prompts) => setupAgentEnv(undefined, prompts) },
      { name: "shell", run: (prompts) => setupShell(prompts, "linux") },
      { name: "bash alias", run: setupBash },
    ];

    for (const setup of directSetups) {
      const prompts = new FakePrompts({});
      await assert.rejects(setup.run(prompts), /roll config migrate/u, setup.name);
      assert.deepEqual(prompts.messages, [], setup.name);
      assert.equal(readFileSync(configPath, "utf-8"), raw, setup.name);
    }

    const prompts = new FakePrompts({});
    await assert.rejects(runConfigSetup(undefined, undefined, prompts), /roll config migrate/u);
    assert.deepEqual(prompts.messages, ["Roll 配置向导"]);
    assert.equal(readFileSync(configPath, "utf-8"), raw);
  });

  it("writes install config for the China development scenario", async () => {
    await runConfigSetup("install", undefined, new FakePrompts({ select: ["china-dev"] }));

    const config = readConfig(homeDir);
    assert.deepEqual(config["install"], {
      registry: "https://registry.npmmirror.com",
      "fetch-retries": 3,
      "prefer-offline": false,
      "network-timeout-ms": 120000,
    });
  });

  it("writes install config for a private registry scenario", async () => {
    await runConfigSetup(
      "install",
      undefined,
      new FakePrompts({
        select: ["private-registry"],
        text: ["https://registry.internal.example.com"],
      }),
    );

    const config = readConfig(homeDir);
    assert.equal(
      (config["install"] as Record<string, unknown>)["registry"],
      "https://registry.internal.example.com",
    );
  });

  it("preserves legal config changes made while install prompts are open", async () => {
    const configPath = resolve(cwd, "roll.config.yaml");
    writeFileSync(configPath, "ask: {}\n", "utf-8");
    const externallyUpdated = "ask:\n  confirm-threshold: 0.75\n";
    const prompts = new TextCallbackPrompts(
      {
        select: ["private-registry"],
        text: ["https://registry.internal.example.com"],
      },
      () => writeFileSync(configPath, externallyUpdated, "utf-8"),
    );

    await setupInstall(prompts);

    const config = readConfig(cwd);
    assert.deepEqual(config["ask"], { "confirm-threshold": 0.75 });
    assert.equal(
      (config["install"] as Record<string, unknown>)["registry"],
      "https://registry.internal.example.com",
    );
  });

  it("rejects a migration introduced while install prompts are open", async () => {
    const configPath = resolve(cwd, "roll.config.yaml");
    writeFileSync(configPath, "ask: {}\n", "utf-8");
    const externallyUpdated = "runtime:\n  bash:\n    enabled: true\n";
    const prompts = new TextCallbackPrompts(
      {
        select: ["private-registry"],
        text: ["https://registry.internal.example.com"],
      },
      () => writeFileSync(configPath, externallyUpdated, "utf-8"),
    );

    await assert.rejects(setupInstall(prompts), /roll config migrate/u);

    assert.equal(readFileSync(configPath, "utf-8"), externallyUpdated);
    assert.equal(
      readdirSync(cwd).filter((entry) => entry.startsWith("roll.config.yaml.bak.")).length,
      0,
    );
  });

  it("writes chat shell runtime config when enabled", async () => {
    await setupShell(new FakePrompts({ confirm: [true, true, false] }), "linux");

    const config = readConfig(homeDir);
    assert.deepEqual(config["runtime"], {
      shell: {
        enabled: true,
        "auto-approve-safe": true,
        session: { enabled: false },
      },
    });
  });

  it("Windows shell setup skips POSIX-only auto approve but configures session exec", async () => {
    const prompts = new FakePrompts({ confirm: [true, true] });
    await setupShell(prompts, "win32");

    const config = readConfig(homeDir);
    assert.deepEqual(config["runtime"], {
      shell: { enabled: true, session: { enabled: true } },
    });
    assert.ok(!prompts.messages.some((message) => message.includes("安全只读命令")));
    assert.ok(prompts.messages.some((message) => message.includes("长跑命令会话")));
    assert.doesNotMatch(prompts.messages.join("\n"), /one-shot/u);
    assert.match(prompts.messages.join("\n"), /roll\.powershell: auto/u);
    assert.match(prompts.messages.join("\n"), /roll\.exec_command: auto/u);
  });

  it("bash setup alias writes only the shell disable flag when declined", async () => {
    await runConfigSetup("bash", undefined, new FakePrompts({ confirm: [false] }));

    const config = readConfig(homeDir);
    assert.deepEqual(config["runtime"], { shell: { enabled: false } });
  });

  it("updates a discovered parent config instead of creating a nested config", async () => {
    const childDir = resolve(cwd, "nested", "workspace");
    mkdirSync(childDir, { recursive: true });
    writeFileSync(
      resolve(cwd, "roll.config.yaml"),
      `llm:
  default-provider: anthropic
  default-model: test
  providers: {}
ask: {}
agents:
  data-dir: ~/.roll-agent/agents
`,
      "utf-8",
    );
    process.chdir(childDir);

    await runConfigSetup("install", undefined, new FakePrompts({ select: ["china-dev"] }));

    assert.equal(existsSync(resolve(childDir, "roll.config.yaml")), false);
    assert.equal(
      readdirSync(cwd).filter((entry) => entry.startsWith("roll.config.yaml.bak.")).length,
      1,
    );
    const config = readConfig(cwd);
    assert.deepEqual(config["install"], {
      registry: "https://registry.npmmirror.com",
      "fetch-retries": 3,
      "prefer-offline": false,
      "network-timeout-ms": 120000,
    });
  });

  it("writes required agent env values and skips optional env by default", async () => {
    const dataDir = resolve(cwd, "agents-data");
    writeFileSync(
      resolve(cwd, "roll.config.yaml"),
      `llm:
  default-provider: anthropic
  default-model: test
  providers: {}
ask: {}
agents:
  data-dir: ${dataDir}
`,
      "utf-8",
    );
    const store = new AgentStore(dataDir);
    store.add(makeAgent("fixture-agent"));

    const prompts = new FakePrompts({
      text: ["https://api.example.com"],
      password: ["secret-token"],
      confirm: [false],
    });
    await runConfigSetup("agent", "fixture-agent", prompts);

    const config = readConfig(cwd);
    const agents = config["agents"] as Record<string, unknown>;
    const env = agents["env"] as Record<string, Record<string, string>>;
    assert.deepEqual(env["fixture-agent"], {
      API_URL: "https://api.example.com",
      API_TOKEN: "secret-token",
    });
    const output = prompts.messages.join("\n");
    assert.match(output, /API_TOKEN 将以明文写入/);
    assert.match(output, /下次 roll run \/ roll ask/);
  });

  it("uses installed Smart Reply declarations over stale required fields without rewriting the registry", async (t) => {
    const dataDir = resolve(cwd, "agents-data");
    const configPath = resolve(cwd, "roll.config.yaml");
    writeFileSync(configPath, `agents:\n  data-dir: ${dataDir}\n`);
    const agent = makeAgent("smart-reply-agent");
    const store = new AgentStore(dataDir);
    const required = [
      { name: "REPLY_AUTHORITY_URL", secret: false },
      { name: "REPLY_AUTHORITY_BEARER_TOKEN", secret: true },
    ];
    store.add({
      ...agent,
      installPath: resolve(import.meta.dirname, "../../../../../agents/smart-reply"),
      skill: { ...agent.skill, env: { required } },
    });
    const prompts = new FakePrompts({ confirm: [false] });
    await setupAgentEnv(agent.skill.name, prompts);
    assert.ok(prompts.messages.includes("是否配置可选环境变量？"));
    assert.doesNotMatch(prompts.messages.join("\n"), /REPLY_AUTHORITY_/);
    assert.doesNotMatch(readFileSync(configPath, "utf8"), /REPLY_AUTHORITY_/);
    const output: string[] = [];
    t.mock.method(console, "log", (line: string) => output.push(line));
    explainConfig("agents.env.smart-reply-agent");
    for (const { name } of required) assert.ok(output.join("\n").includes(`${name}: 可选`));
    assert.deepEqual(store.findByName(agent.skill.name)?.skill.env, { required });
  });

  it("offers static overrides but never prompts for the managed ticket file", async () => {
    const dataDir = resolve(cwd, "agents-data");
    writeFileSync(resolve(cwd, "roll.config.yaml"), `agents:\n  data-dir: ${dataDir}\n`);
    const agent = makeAgent("smart-reply-agent");
    const store = new AgentStore(dataDir);
    store.add({
      ...agent,
      skill: {
        ...agent.skill,
        env: {
          optional: [
            { name: "REPLY_AUTHORITY_TOKEN_FILE", configurable: false, secret: false },
            { name: "REPLY_AUTHORITY_TIMEOUT_MS", secret: false },
          ],
        },
      },
    });
    const prompts = new FakePrompts({ confirm: [true, false], text: ["65000"] });
    await setupAgentEnv(agent.skill.name, prompts);
    assert.doesNotMatch(prompts.messages.join("\n"), /REPLY_AUTHORITY_TOKEN_FILE/);
    assert.deepEqual(readConfig(cwd)["agents"], {
      "data-dir": dataDir,
      env: { "smart-reply-agent": { REPLY_AUTHORITY_TIMEOUT_MS: "65000" } },
    });
  });

  it("tells core-managed agents how to apply env changes", async () => {
    const dataDir = resolve(cwd, "agents-data");
    writeFileSync(
      resolve(cwd, "roll.config.yaml"),
      `llm:
  default-provider: anthropic
  default-model: test
  providers: {}
ask: {}
agents:
  data-dir: ${dataDir}
`,
      "utf-8",
    );
    const store = new AgentStore(dataDir);
    store.add({
      ...makeAgent("managed-agent"),
      transport: { type: "streamable-http", endpoint: "http://127.0.0.1:3100/mcp" },
      runtime: {
        ownership: "core-managed",
        start: { command: "node" },
        endpoint: { path: "/mcp", port: 3100 },
      },
    });

    const prompts = new FakePrompts({
      text: ["https://api.example.com"],
      password: ["secret-token"],
      confirm: [false],
    });
    await runConfigSetup("agent", "managed-agent", prompts);

    assert.match(
      prompts.messages.join("\n"),
      /roll agent stop managed-agent && roll agent start managed-agent/,
    );
  });

  it("keeps existing secret agent env when the password prompt is blank", async () => {
    const dataDir = resolve(cwd, "agents-data");
    writeFileSync(
      resolve(cwd, "roll.config.yaml"),
      `llm:
  default-provider: anthropic
  default-model: test
  providers: {}
ask: {}
agents:
  data-dir: ${dataDir}
  env:
    fixture-agent:
      API_URL: https://existing.example.com
      API_TOKEN: existing-token
`,
      "utf-8",
    );
    const store = new AgentStore(dataDir);
    store.add(makeAgent("fixture-agent"));

    const prompts = new FakePrompts({
      password: [""],
      confirm: [false],
    });
    await runConfigSetup("agent", "fixture-agent", prompts);

    const config = readConfig(cwd);
    const agents = config["agents"] as Record<string, unknown>;
    const env = agents["env"] as Record<string, Record<string, string>>;
    assert.deepEqual(env["fixture-agent"], {
      API_URL: "https://existing.example.com",
      API_TOKEN: "existing-token",
    });
    assert.match(prompts.messages.join("\n"), /API_TOKEN（必填，回车保留当前值）/);
  });

  it("keeps an agent env placeholder instead of materializing its resolved secret", async () => {
    const dataDir = resolve(cwd, "agents-data");
    const configPath = resolve(cwd, "roll.config.yaml");
    writeFileSync(
      configPath,
      `llm:
  default-provider: anthropic
  default-model: test
  providers: {}
ask: {}
agents:
  data-dir: ${dataDir}
  env:
    fixture-agent:
      API_URL: https://existing.example.com
      API_TOKEN: \${FIXTURE_API_TOKEN}
`,
      "utf-8",
    );
    new AgentStore(dataDir).add(makeAgent("fixture-agent"));
    const previousToken = process.env["FIXTURE_API_TOKEN"];
    process.env["FIXTURE_API_TOKEN"] = "resolved-secret-must-not-be-written";

    try {
      const prompts = new FakePrompts({ password: [""], confirm: [false] });
      await runConfigSetup("agent", "fixture-agent", prompts);

      const raw = readFileSync(configPath, "utf-8");
      assert.match(raw, /API_TOKEN: \$\{FIXTURE_API_TOKEN\}/u);
      assert.doesNotMatch(raw, /resolved-secret-must-not-be-written/u);
      assert.match(prompts.messages.join("\n"), /环境变量占位符/u);
    } finally {
      restoreEnv("FIXTURE_API_TOKEN", previousToken);
    }
  });

  it("marks cancelled setup as a non-zero exit", async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await runConfigSetup(undefined, undefined, new CancelPrompts({}));

      assert.equal(process.exitCode, 1);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("warns when an LLM API key would be written in plaintext", async () => {
    const prompts = new FakePrompts({
      select: ["openai"],
      text: ["gpt-4.1", ""],
      password: ["sk-plaintext"],
    });
    await runConfigSetup("llm", undefined, prompts);

    assert.match(prompts.messages.join("\n"), /将以明文写入/);
  });

  it("does not warn when the LLM API key uses an env reference", async () => {
    const prompts = new FakePrompts({
      select: ["openai"],
      text: ["gpt-4.1", ""],
      password: ["$" + "{OPENAI_API_KEY}"],
    });
    await runConfigSetup("llm", undefined, prompts);

    assert.doesNotMatch(prompts.messages.join("\n"), /将以明文写入/);
  });

  it("can persist required agent env values from the current shell", async () => {
    const previousApiUrl = process.env["API_URL"];
    const previousApiToken = process.env["API_TOKEN"];
    try {
      process.env["API_URL"] = "https://shell.example.com";
      process.env["API_TOKEN"] = "shell-token";
      const dataDir = resolve(cwd, "agents-data");
      writeFileSync(
        resolve(cwd, "roll.config.yaml"),
        `llm:
  default-provider: anthropic
  default-model: test
  providers: {}
ask: {}
agents:
  data-dir: ${dataDir}
`,
        "utf-8",
      );
      const store = new AgentStore(dataDir);
      store.add(makeAgent("fixture-agent"));
      const prompts = new FakePrompts({ confirm: [true, true, false] });

      await runConfigSetup("agent", "fixture-agent", prompts);

      const config = readConfig(cwd);
      const agents = config["agents"] as Record<string, unknown>;
      const env = agents["env"] as Record<string, Record<string, string>>;
      assert.deepEqual(env["fixture-agent"], {
        API_URL: "https://shell.example.com",
        API_TOKEN: "shell-token",
      });
      assert.match(prompts.messages.join("\n"), /当前 shell 临时环境变量/);
    } finally {
      if (previousApiUrl === undefined) {
        delete process.env["API_URL"];
      } else {
        process.env["API_URL"] = previousApiUrl;
      }
      if (previousApiToken === undefined) {
        delete process.env["API_TOKEN"];
      } else {
        process.env["API_TOKEN"] = previousApiToken;
      }
    }
  });
});

describe("config explain", () => {
  let stdout: string[];
  let stderr: string[];
  const originalLog = console.log;
  const originalError = console.error;

  beforeEach(() => {
    stdout = [];
    stderr = [];
    console.log = (message?: unknown) => {
      stdout.push(String(message ?? ""));
    };
    console.error = (message?: unknown) => {
      stderr.push(String(message ?? ""));
    };
  });

  afterEach(() => {
    console.log = originalLog;
    console.error = originalError;
    process.exitCode = undefined;
  });

  it("explains a global config path", () => {
    explainConfig("install.registry");

    assert.match(stdout.join("\n"), /npm Registry/);
    assert.match(stdout.join("\n"), /roll config setup install/);
  });

  it("keeps global guidance defaults in sync with DEFAULT_CONFIG", () => {
    const expectedDefaults = [
      ["llm.default-provider", DEFAULT_CONFIG.llm.defaultProvider],
      ["llm.default-model", DEFAULT_CONFIG.llm.defaultModel],
      ["install.fetch-retries", DEFAULT_CONFIG.install.fetchRetries],
      ["install.prefer-offline", DEFAULT_CONFIG.install.preferOffline],
      ["install.network-timeout-ms", DEFAULT_CONFIG.install.networkTimeoutMs],
      ["agents.data-dir", DEFAULT_CONFIG.agents.dataDir],
    ] as const;

    for (const [path, expectedDefault] of expectedDefaults) {
      const guidance = findConfigGuidance(path);
      assert.ok(guidance, `missing guidance for ${path}`);
      assert.equal(guidance.defaultBehavior?.includes(`\`${String(expectedDefault)}\``), true);
    }
  });

  it("documents session exec for POSIX and Windows PowerShell backends", () => {
    const guidance = findConfigGuidance("runtime.shell.session.enabled");
    assert.ok(guidance);
    assert.match(guidance.purpose, /macOS\/Linux/u);
    assert.match(guidance.purpose, /Windows PowerShell 7\+/u);
    assert.match(guidance.purpose, /roll__exec_list/u);
    assert.doesNotMatch(guidance.purpose, /暂未支持/u);
  });

  it("explains a registered agent env path from env declarations", () => {
    const previousCwd = process.cwd();
    const cwd = makeTmpDir();
    try {
      process.chdir(cwd);
      const dataDir = resolve(cwd, "agents-data");
      writeFileSync(
        resolve(cwd, "roll.config.yaml"),
        `llm:
  default-provider: anthropic
  default-model: test
  providers: {}
ask: {}
agents:
  data-dir: ${dataDir}
  env:
    fixture-agent:
      API_URL: https://configured.example.com
`,
        "utf-8",
      );
      const store = new AgentStore(dataDir);
      store.add(makeAgent("fixture-agent"));

      explainConfig("agents.env.fixture-agent.API_URL");

      const output = stdout.join("\n");
      assert.match(output, /Agent 环境变量: API_URL/);
      assert.match(output, /用途: Upstream API base URL/);
      assert.match(output, /当前来源: agents.env/);
      assert.match(output, /当前 YAML: 已配置/);
    } finally {
      process.chdir(previousCwd);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reports unknown config paths", () => {
    explainConfig("unknown.path");

    assert.equal(process.exitCode, 1);
    assert.match(stderr.join("\n"), /未找到配置说明/);
  });
});
