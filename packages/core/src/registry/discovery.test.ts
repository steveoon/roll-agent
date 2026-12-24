import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { RegisteredAgent } from "../types/agent.ts";
import { discoverAgent, withCurrentReplyEnv } from "./discovery.ts";

function makeTmpDir(): string {
  const dir = resolve(tmpdir(), `roll-test-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("discoverAgent", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refreshes only local reply declarations and keeps the registered runtime and secret flags", () => {
    const agent: RegisteredAgent = {
      skill: {
        name: "browser-use-agent",
        description: "registered",
        metadata: {},
        env: { required: [{ name: "TOKEN", secret: true }] },
      },
      transport: { type: "stdio", command: "original" },
      runtime: { ownership: "on-demand" },
      installPath: tmpDir,
      registeredAt: new Date().toISOString(),
      status: "idle",
    };
    const skillPath = resolve(tmpDir, "SKILL.md");
    const envPath = resolve(tmpDir, "env.yaml");
    const skill = `---
name: browser-use-agent
description: updated
metadata:
  roll-env-file: env.yaml
  roll-command: new-command
---
`;
    writeFileSync(skillPath, skill);
    assert.equal(withCurrentReplyEnv(agent), agent);
    writeFileSync(envPath, "optional: [");
    assert.equal(withCurrentReplyEnv(agent), agent);
    writeFileSync(envPath, "optional: [{ name: TOKEN, secret: false }]");
    const refreshed = withCurrentReplyEnv(agent);
    assert.deepEqual(refreshed, {
      ...agent,
      skill: { ...agent.skill, env: { optional: [{ name: "TOKEN", secret: true }] } },
    });
    const remote = {
      ...agent,
      source: { type: "remote-manifest", endpoint: "https://example.com/mcp" },
    } as const;
    assert.equal(withCurrentReplyEnv(remote), remote);
    writeFileSync(skillPath, skill.replace("browser-use-agent", "reply-policy-tuner-agent"));
    assert.equal(withCurrentReplyEnv(agent), agent);
    const tuner = { ...agent, skill: { ...agent.skill, name: "reply-policy-tuner-agent" } };
    assert.equal(withCurrentReplyEnv(tuner), tuner);
  });

  it("should parse a valid SKILL.md with stdio transport", () => {
    const skillMd = `---
name: test-agent
description: A test agent
metadata:
  roll-transport: stdio
  roll-command: node src/index.ts
---

This agent does testing.
`;
    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);

    const result = discoverAgent(tmpDir);
    assert.equal(result.skill.name, "test-agent");
    assert.equal(result.skill.description, "A test agent");
    assert.equal(result.transport.type, "stdio");
    assert.equal(result.runtime.ownership, "on-demand");
    if (result.transport.type === "stdio") {
      assert.equal(result.transport.command, "node");
      assert.deepEqual(result.transport.args, ["src/index.ts"]);
    }
    assert.equal(result.skillBody, "This agent does testing.");
  });

  it("should parse streamable-http transport", () => {
    const skillMd = `---
name: remote-agent
description: A remote agent
metadata:
  roll-transport: streamable-http
  roll-endpoint: http://localhost:8100/mcp
---
`;
    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);

    const result = discoverAgent(tmpDir);
    assert.equal(result.transport.type, "streamable-http");
    assert.equal(result.runtime.ownership, "external-managed");
    if (result.transport.type === "streamable-http") {
      assert.equal(result.transport.endpoint, "http://localhost:8100/mcp");
    }
  });

  it("should default to stdio when no transport specified", () => {
    const skillMd = `---
name: default-agent
description: Agent with default transport
metadata: {}
---
`;
    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);

    const result = discoverAgent(tmpDir);
    assert.equal(result.transport.type, "stdio");
    assert.equal(result.runtime.ownership, "on-demand");
  });

  it("should throw when SKILL.md is missing", () => {
    assert.throws(
      () => discoverAgent(tmpDir),
      (err: Error) => err.message.includes("SKILL.md not found"),
    );
  });

  it("should throw when name is missing", () => {
    const skillMd = `---
description: No name agent
metadata: {}
---
`;
    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);

    assert.throws(
      () => discoverAgent(tmpDir),
      (err: Error) => err.message.includes("name"),
    );
  });

  it("should throw when description is missing", () => {
    const skillMd = `---
name: no-desc
metadata: {}
---
`;
    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);

    assert.throws(
      () => discoverAgent(tmpDir),
      (err: Error) => err.message.includes("description"),
    );
  });

  it("should throw when streamable-http has no endpoint", () => {
    const skillMd = `---
name: broken-remote
description: Missing endpoint
metadata:
  roll-transport: streamable-http
---
`;
    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);

    assert.throws(
      () => discoverAgent(tmpDir),
      (err: Error) => err.message.includes("roll-endpoint"),
    );
  });

  it("should extract optional license and compatibility", () => {
    const skillMd = `---
name: full-agent
description: Full metadata
license: MIT
compatibility: ">=22.6.0"
metadata: {}
---
`;
    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);

    const result = discoverAgent(tmpDir);
    assert.equal(result.skill.license, "MIT");
    assert.equal(result.skill.compatibility, ">=22.6.0");
  });

  it("should parse structured env declarations from roll-env-file", () => {
    const skillMd = `---
name: env-agent
description: Agent with env requirements
metadata:
  roll-env-file: references/env.yaml
---
`;
    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);
    mkdirSync(resolve(tmpDir, "references"), { recursive: true });
    writeFileSync(
      resolve(tmpDir, "references/env.yaml"),
      `required:
  - name: API_TOKEN
    purpose: Access upstream API
    example: \${API_TOKEN}
    secret: true
optional:
  - name: MODEL_ID
    purpose: Override model selection
    default: provider/default-model
    type: string
    configurable: false
    sourcePath: [runtime, model]
`,
    );

    const result = discoverAgent(tmpDir);
    assert.deepEqual(result.skill.env, {
      required: [
        {
          name: "API_TOKEN",
          purpose: "Access upstream API",
          example: "$" + "{API_TOKEN}",
          secret: true,
        },
      ],
      optional: [
        {
          name: "MODEL_ID",
          purpose: "Override model selection",
          default: "provider/default-model",
          type: "string",
          configurable: false,
          sourcePath: ["runtime", "model"],
        },
      ],
    });
  });

  it("should parse legacy mapped env declarations from roll-env-file", () => {
    const skillMd = `---
name: legacy-env-agent
description: Agent with legacy env requirements
metadata:
  roll-env-file: references/env.yaml
---
`;
    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);
    mkdirSync(resolve(tmpDir, "references"), { recursive: true });
    writeFileSync(
      resolve(tmpDir, "references/env.yaml"),
      `env:
  SPONGE_MCP_BASE_URL:
    required: true
    purpose: Sponge MCP Server address
    example: https://sponge-mcp.example.com
  SPONGE_MCP_ACCESS_TOKEN:
    required: true
    purpose: Sponge MCP Server access token
  OCTOPUS_BINDING_SHADOW:
    required: false
    purpose: Keep entity binding results out of SQL generation
    example: "false"
  OCTOPUS_SAMPLING_MAX_TOKENS:
    required: false
    purpose: Max tokens for MCP sampling
    default: "4096"
`,
    );

    const result = discoverAgent(tmpDir);
    assert.deepEqual(result.skill.env, {
      required: [
        {
          name: "SPONGE_MCP_BASE_URL",
          purpose: "Sponge MCP Server address",
          example: "https://sponge-mcp.example.com",
        },
        {
          name: "SPONGE_MCP_ACCESS_TOKEN",
          purpose: "Sponge MCP Server access token",
        },
      ],
      optional: [
        {
          name: "OCTOPUS_BINDING_SHADOW",
          purpose: "Keep entity binding results out of SQL generation",
          example: "false",
        },
        {
          name: "OCTOPUS_SAMPLING_MAX_TOKENS",
          purpose: "Max tokens for MCP sampling",
          default: "4096",
        },
      ],
    });
  });

  it("should throw when roll-env-file is missing", () => {
    const skillMd = `---
name: missing-env-agent
description: Missing env file
metadata:
  roll-env-file: references/env.yaml
---
`;
    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);

    assert.throws(
      () => discoverAgent(tmpDir),
      (err: Error) => err.message.includes("roll-env-file not found"),
    );
  });

  it("should reject roll-env-file that escapes agent directory", () => {
    const skillMd = `---
name: escaped-env-agent
description: Escaped env file
metadata:
  roll-env-file: ../env.yaml
---
`;
    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);
    writeFileSync(resolve(tmpDir, "..", "env.yaml"), "required: []\n", "utf-8");

    assert.throws(
      () => discoverAgent(tmpDir),
      (err: Error) => err.message.includes("must stay within agent directory"),
    );
  });

  it("should reject roll-env-file symlinks that escape agent directory", () => {
    const externalEnvPath = resolve(tmpDir, "..", `external-env-${randomUUID()}.yaml`);
    const skillMd = `---
name: escaped-env-agent
description: Escaped env file
metadata:
  roll-env-file: references/env.yaml
---
`;

    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);
    mkdirSync(resolve(tmpDir, "references"), { recursive: true });
    writeFileSync(externalEnvPath, "required:\n  - name: API_TOKEN\n", "utf-8");
    symlinkSync(externalEnvPath, resolve(tmpDir, "references", "env.yaml"));

    assert.throws(
      () => discoverAgent(tmpDir),
      (err: Error) => err.message.includes("must stay within agent directory"),
    );
  });

  it("should prefer package.json#rollAgent for core-managed http agents", () => {
    const skillMd = `---
name: browser-use-agent
description: Browser use agent
---

Tools list
`;
    const packageJson = JSON.stringify({
      name: "@roll-agent/browser-use-agent",
      version: "0.1.0",
      rollAgent: {
        runtime: {
          ownership: "core-managed",
          transport: "streamable-http",
        },
        start: {
          command: "node",
          args: ["dist/index.js"],
        },
        endpoint: {
          path: "/mcp",
          port: 3100,
        },
        setup: {
          playwright: {
            browsers: ["chromium"],
          },
        },
      },
    });

    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);
    writeFileSync(resolve(tmpDir, "package.json"), packageJson, "utf-8");

    const result = discoverAgent(tmpDir);
    assert.equal(result.transport.type, "streamable-http");
    assert.equal(result.transport.endpoint, "http://127.0.0.1:3100/mcp");
    assert.equal(result.runtime.ownership, "core-managed");
    if (result.runtime.ownership === "core-managed") {
      assert.equal(result.runtime.start.command, "node");
      assert.deepEqual(result.runtime.start.args, ["dist/index.js"]);
      assert.deepEqual(result.runtime.endpoint, { path: "/mcp", port: 3100 });
      assert.deepEqual(result.runtime.setup, { playwright: { browsers: ["chromium"] } });
    }
  });

  it("browser-use-agent should default to no browser setup", () => {
    const result = discoverAgent(resolve(import.meta.dirname, "../../../../agents/browser-use"));

    assert.equal(result.skill.name, "browser-use-agent");
    assert.equal(result.runtime.ownership, "core-managed");
    if (result.runtime.ownership === "core-managed") {
      assert.equal(result.runtime.setup, undefined);
    }
  });

  it("smart-reply-agent supports login without requiring static credentials", () => {
    const result = discoverAgent(resolve(import.meta.dirname, "../../../../agents/smart-reply"));

    assert.equal(result.skill.name, "smart-reply-agent");
    assert.ok(result.skill.env);
    assert.deepEqual(result.skill.env.required ?? [], []);
    const optional = new Map(result.skill.env.optional?.map((item) => [item.name, item]));
    assert.equal(optional.get("REPLY_AUTHORITY_URL")?.type, "url");
    assert.equal(optional.get("REPLY_AUTHORITY_BEARER_TOKEN")?.secret, true);
    assert.equal(optional.get("REPLY_AUTHORITY_TIMEOUT_MS")?.default, "60000");
    assert.equal(optional.get("REPLY_AUTHORITY_TOKEN_FILE")?.configurable, false);
  });

  it("should prefer package.json#rollAgent for stdio on-demand agents", () => {
    const skillMd = `---
name: installable-stdio
description: Installable stdio agent
---
`;
    const packageJson = JSON.stringify({
      name: "@roll-agent/installable-stdio",
      version: "0.1.0",
      rollAgent: {
        runtime: {
          ownership: "on-demand",
          transport: "stdio",
        },
        start: {
          command: "node",
          args: ["dist/index.js"],
        },
      },
    });

    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);
    writeFileSync(resolve(tmpDir, "package.json"), packageJson, "utf-8");

    const result = discoverAgent(tmpDir);
    assert.equal(result.transport.type, "stdio");
    assert.equal(result.runtime.ownership, "on-demand");
    if (result.transport.type === "stdio") {
      assert.equal(result.transport.command, "node");
      assert.deepEqual(result.transport.args, ["dist/index.js"]);
    }
  });

  it("should support package.json#rollAgent for external-managed streamable-http agents", () => {
    const skillMd = `---
name: external-http-agent
description: External managed HTTP agent
---
`;
    const packageJson = JSON.stringify({
      name: "@roll-agent/external-http-agent",
      version: "0.1.0",
      rollAgent: {
        runtime: {
          ownership: "external-managed",
          transport: "streamable-http",
        },
        endpoint: {
          url: "https://api.example.com/mcp",
        },
      },
    });

    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);
    writeFileSync(resolve(tmpDir, "package.json"), packageJson, "utf-8");

    const result = discoverAgent(tmpDir);
    assert.equal(result.transport.type, "streamable-http");
    assert.equal(result.transport.endpoint, "https://api.example.com/mcp");
    assert.equal(result.runtime.ownership, "external-managed");
  });

  it("should throw when rollAgent conflicts with legacy runtime metadata", () => {
    const skillMd = `---
name: conflict-agent
description: conflicting runtime config
metadata:
  roll-transport: streamable-http
  roll-endpoint: http://localhost:9999/mcp
---
`;
    const packageJson = JSON.stringify({
      name: "@roll-agent/conflict-agent",
      version: "0.1.0",
      rollAgent: {
        runtime: {
          ownership: "core-managed",
          transport: "streamable-http",
        },
        start: {
          command: "node",
          args: ["dist/index.js"],
        },
        endpoint: {
          path: "/mcp",
          port: 3100,
        },
      },
    });

    writeFileSync(resolve(tmpDir, "SKILL.md"), skillMd);
    writeFileSync(resolve(tmpDir, "package.json"), packageJson, "utf-8");

    assert.throws(
      () => discoverAgent(tmpDir),
      (err: Error) => err.message.includes("Conflicting runtime metadata"),
    );
  });
});

describe("discoverAgent stdio maxBufferSize", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeStdioManifest(maxBufferSize: unknown): void {
    writeFileSync(
      resolve(tmpDir, "SKILL.md"),
      "---\nname: big-output\ndescription: Big output agent\n---\n",
    );
    writeFileSync(
      resolve(tmpDir, "package.json"),
      JSON.stringify({
        name: "big-output",
        version: "0.1.0",
        rollAgent: {
          runtime: { ownership: "on-demand", transport: "stdio" },
          start: { command: "node", args: ["dist/index.js"], maxBufferSize },
        },
      }),
      "utf-8",
    );
  }

  it("reads start.maxBufferSize from package.json#rollAgent into the stdio transport", () => {
    writeStdioManifest(33_554_432);

    const result = discoverAgent(tmpDir);

    assert.deepEqual(result.transport, {
      type: "stdio",
      command: "node",
      args: ["dist/index.js"],
      maxBufferSize: 33_554_432,
    });
  });

  it("leaves maxBufferSize unset when package.json#rollAgent does not declare it", () => {
    writeStdioManifest(undefined);

    const result = discoverAgent(tmpDir);

    assert.deepEqual(result.transport, { type: "stdio", command: "node", args: ["dist/index.js"] });
  });

  for (const invalid of ["32MiB", 0, -1, 1.5]) {
    it(`rejects package.json#rollAgent start.maxBufferSize ${JSON.stringify(invalid)}`, () => {
      writeStdioManifest(invalid);

      assert.throws(
        () => discoverAgent(tmpDir),
        (err: Error) => err.message.includes("start.maxBufferSize"),
      );
    });
  }

  it("reads roll-max-buffer-size from SKILL.md metadata into the stdio transport", () => {
    writeFileSync(
      resolve(tmpDir, "SKILL.md"),
      '---\nname: big-output\ndescription: Big output agent\nmetadata:\n  roll-command: python3 agent.py\n  roll-max-buffer-size: "33554432"\n---\n',
    );

    const result = discoverAgent(tmpDir);

    assert.deepEqual(result.transport, {
      type: "stdio",
      command: "python3",
      args: ["agent.py"],
      maxBufferSize: 33_554_432,
    });
  });

  it("rejects a non-integer roll-max-buffer-size in SKILL.md metadata", () => {
    writeFileSync(
      resolve(tmpDir, "SKILL.md"),
      "---\nname: big-output\ndescription: Big output agent\nmetadata:\n  roll-command: python3 agent.py\n  roll-max-buffer-size: lots\n---\n",
    );

    assert.throws(
      () => discoverAgent(tmpDir),
      (err: Error) => err.message.includes("roll-max-buffer-size"),
    );
  });

  it("ignores roll-max-buffer-size for streamable-http transports", () => {
    writeFileSync(
      resolve(tmpDir, "SKILL.md"),
      '---\nname: big-output\ndescription: Big output agent\nmetadata:\n  roll-transport: streamable-http\n  roll-endpoint: http://127.0.0.1:8100/mcp\n  roll-max-buffer-size: "33554432"\n---\n',
    );

    const result = discoverAgent(tmpDir);

    assert.deepEqual(result.transport, {
      type: "streamable-http",
      endpoint: "http://127.0.0.1:8100/mcp",
    });
  });
});
