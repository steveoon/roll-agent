import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { WorkflowStore, type WorkflowDraftInput } from "./store.ts";

const draft: WorkflowDraftInput = {
  id: "example-search",
  name: "Example search",
  description: "Search the example site",
  source: 'return await browser.text({css:"h1"});',
  appliesTo: { origins: ["https://example.com"], pathPrefix: "/search" },
  allowedOrigins: ["https://example.com"],
  capabilities: ["read"],
  parameterSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    additionalProperties: false,
  },
  postconditions: [{ kind: "visible", target: { css: "h1" } }],
};
const receipt = {
  compiled: true,
  success: true,
  verifiedAssertions: 1,
  executionDigest: "a".repeat(64),
} as const;

test("drafts need exact-version validation and explicit activation; revisions are isolated", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "roll-workflows-"));
  t.after(async () => await rm(root, { recursive: true, force: true }));
  const store = new WorkflowStore({ root });
  const first = await store.saveDraft(draft);
  assert.equal(first.state.status, "draft");
  assert.deepEqual(await store.listApplicableActive("https://example.com/search"), []);
  await assert.rejects(store.setStatus(draft.id, first.version, "active"), /Activation requires/);
  await store.recordValidation(draft.id, first.version, receipt);
  await store.setStatus(draft.id, first.version, "active");
  assert.equal((await store.listApplicableActive("https://example.com/search?q=test")).length, 1);
  assert.deepEqual(await store.listApplicableActive("https://other.example/search"), []);
  assert.deepEqual(await store.listApplicableActive("https://example.com/account"), []);
  const next = await store.saveDraft({ ...draft, source: `${draft.source}\n// revision` });
  assert.notEqual(next.version, first.version);
  assert.equal(next.state.status, "draft");
  assert.deepEqual(next.state.validations, []);
  await assert.rejects(store.setStatus(draft.id, next.version, "active"));
  assert.equal((await store.saveDraft(draft)).state.status, "active");
  await store.setStatus(draft.id, first.version, "disabled");
  assert.deepEqual(await store.listApplicableActive("https://example.com/search"), []);
  await store.setStatus(draft.id, first.version, "active");
  await store.setStatus(draft.id, first.version, "suspended");
  assert.deepEqual(await store.listApplicableActive("https://example.com/search"), []);
});

test("concurrent saves and validation writes preserve versions and bounded receipts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "roll-workflows-"));
  t.after(async () => await rm(root, { recursive: true, force: true }));
  const stores = [new WorkflowStore({ root }), new WorkflowStore({ root })];
  const versions = await Promise.all(
    Array.from({ length: 8 }, async (_, index) => await stores[index % 2]!.saveDraft(draft)),
  );
  assert.equal(new Set(versions.map((item) => item.version)).size, 1);
  const version = versions[0]!.version;
  await Promise.all(
    Array.from(
      { length: 12 },
      async (_, index) =>
        await stores[index % 2]!.recordValidation(draft.id, version, {
          ...receipt,
          executionDigest: index.toString(16).padStart(64, "0"),
        }),
    ),
  );
  assert.equal((await stores[0]!.getVersion(draft.id, version)).state.validations.length, 10);
  const files = await readdir(join(root, draft.id));
  assert.equal(files.length, 2);
  for (const file of files) {
    assert.doesNotMatch(
      await readFile(join(root, draft.id, file), "utf8"),
      /runtimeArgs|messageBody|cookieValue/,
    );
  }
  await assert.rejects(
    stores[0]!.recordValidation(draft.id, version, {
      ...receipt,
      runtimeArgs: "secret",
    } as typeof receipt),
    /unrecognized/i,
  );
});

test("reject traversal, symlinks and modified immutable contents", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "roll-workflows-"));
  t.after(async () => await rm(root, { recursive: true, force: true }));
  const store = new WorkflowStore({ root });
  await assert.rejects(store.saveDraft({ ...draft, id: "../escape" }));
  const version = await store.saveDraft(draft);
  const path = join(root, draft.id, `${version.version}.json`);
  const parsed = JSON.parse(await readFile(path, "utf8"));
  parsed.draft.source = "return 'tampered'";
  await writeFile(path, JSON.stringify(parsed));
  await assert.rejects(store.getVersion(draft.id, version.version), /hash mismatch/);
  await symlink(join(root, draft.id), join(root, "linked"));
  await assert.rejects(store.saveDraft({ ...draft, id: "linked" }), /symlink/);
  await rm(path);
  await symlink(join(root, "external.json"), path);
  await assert.rejects(store.getVersion(draft.id, version.version));
});

test("an explicit workflow directory must be usable, absolute and never silently fall back", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "roll-workflow-config-"));
  t.after(async () => await rm(root, { recursive: true, force: true }));
  const store = await WorkflowStore.fromEnvironment({
    BROWSER_WORKFLOW_ROOT: join(root, "private-dir"),
  });
  await assert.rejects(store.getVersion(draft.id, "0".repeat(64)), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /ENOENT/);
    assert.doesNotMatch(error.message, /private-dir/);
    return true;
  });
  const file = join(root, "private-config");
  await writeFile(file, "");
  const link = join(root, "private-link");
  await symlink(root, link, "junction");
  for (const invalid of ["", "private-relative", "~/private-root", file, link]) {
    await assert.rejects(
      WorkflowStore.fromEnvironment({ BROWSER_WORKFLOW_ROOT: invalid }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /BROWSER_WORKFLOW_ROOT/);
        assert.doesNotMatch(error.message, /private/);
        return true;
      },
    );
  }
});

async function listInWorker(home: string, root?: string): Promise<unknown> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "--eval",
      `
        import { bootstrapBrowserUseAgent } from "./startup.ts";
        import { browserWorkflowList } from "./tools/browser-workflows.ts";
        import { shutdownRuntime } from "./runtime-holder.ts";
        const logger = { debug() {}, info() {}, warn() {}, error() {} };
        await bootstrapBrowserUseAgent({ logger });
        process.env.BROWSER_WORKFLOW_ROOT = "changed-after-startup";
        const result = await browserWorkflowList.execute({ url: "https://example.com/search" }, { logger });
        process.stdout.write(JSON.stringify(result.workflows.map(item => item.version)));
        await shutdownRuntime();
      `,
    ],
    {
      cwd: join(import.meta.dirname, ".."),
      env: {
        HOME: home,
        USERPROFILE: home,
        ...(root === undefined ? {} : { BROWSER_WORKFLOW_ROOT: root }),
      },
    },
  );
  return JSON.parse(stdout);
}

test("isolated workers share the user's CLI library through startup config, independently of worker lifetime", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "roll-workflow-user-"));
  t.after(async () => await rm(home, { recursive: true, force: true }));
  const root = join(home, ".roll-agent", "browser", "workflows");
  const store = new WorkflowStore({ root });
  const workerA = await mkdtemp(join(home, "a-"));
  const workerB = await mkdtemp(join(home, "b-"));
  const { version } = await store.saveDraft(draft);
  await store.recordValidation(draft.id, version, receipt);
  await store.setStatus(draft.id, version, "active");
  assert.deepEqual(await listInWorker(home), [version]);
  assert.deepEqual(await listInWorker(workerA, root), [version]);
  assert.deepEqual(await readdir(workerA), []);
  await rm(workerA, { recursive: true });
  assert.deepEqual(await listInWorker(workerB, root), [version]);
  assert.deepEqual(await listInWorker(workerB), []);
  await store.setStatus(draft.id, version, "suspended");
  assert.deepEqual(await listInWorker(workerB, root), []);
});
