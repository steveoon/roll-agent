import assert from "node:assert/strict";
import { test } from "node:test";
import { asSchema } from "ai";
import type { ClientUiOperation, ClientUiRequestResult } from "@roll-agent/protocol";
import { inlineAcyclicLocalJsonSchemaReferences } from "../tool-contracts/json-schema-refs.ts";
import {
  buildClientUiToolset,
  clientUiInspectInputSchema,
  clientUiInspectToolInputSchema,
  clientUiUpdateInputSchema,
  clientUiUpdateToolInputSchema,
} from "./client-ui-tool.ts";
import { ToolRegistry } from "./naming.ts";
import type { NormalizedToolResult } from "./normalize-result.ts";
import { ToolExecutionCoordinator } from "./tool-execution-coordinator.ts";

test("client-ui tool input schemas produce pure non-nullable top-level JSON Schemas and normalize gateway stringified/null inputs", async () => {
  const inspectSchema = asSchema(clientUiInspectToolInputSchema);
  const updateSchema = asSchema(clientUiUpdateToolInputSchema);
  const inspectJsonSchema = await inspectSchema.jsonSchema;
  const updateJsonSchema = await updateSchema.jsonSchema;

  assert.equal(inspectJsonSchema.type, "object");
  assert.equal(updateJsonSchema.type, "object");

  const inspectCatalogProp = inspectJsonSchema.properties?.includeCatalog;
  assert.ok(inspectCatalogProp !== undefined && typeof inspectCatalogProp === "object");
  assert.equal(inspectCatalogProp.type, "boolean");
  assert.equal("anyOf" in inspectCatalogProp, false);
  assert.equal(JSON.stringify(inspectCatalogProp).includes('"null"'), false);

  for (const topKey of [
    "summary",
    "targetScope",
    "expectedRevision",
    "componentId",
    "action",
    "args",
  ] as const) {
    const prop = updateJsonSchema.properties?.[topKey];
    assert.ok(prop !== undefined && typeof prop === "object");
    assert.equal(JSON.stringify(prop).includes('"null"'), false, `${topKey} must not be nullable`);
  }

  const inspectText = JSON.stringify(inspectJsonSchema);
  const updateText = JSON.stringify(updateJsonSchema);
  assert.equal(inspectText.includes('"oneOf"'), false);
  assert.equal(updateText.includes('"oneOf"'), false);

  assert.deepEqual(inlineAcyclicLocalJsonSchemaReferences(inspectJsonSchema).unresolved, []);
  assert.deepEqual(inlineAcyclicLocalJsonSchemaReferences(updateJsonSchema).unresolved, []);

  assert.ok(inspectSchema.validate !== undefined);
  const inspectEmpty = await inspectSchema.validate({});
  assert.equal(inspectEmpty.success, true);
  if (inspectEmpty.success) {
    assert.deepEqual(inspectEmpty.value, {});
  }

  const inspectBoolTrue = await inspectSchema.validate({ includeCatalog: true });
  assert.equal(inspectBoolTrue.success, true);
  if (inspectBoolTrue.success) {
    assert.deepEqual(inspectBoolTrue.value, { includeCatalog: true });
  }

  const inspectStrTrue = await inspectSchema.validate({ includeCatalog: "true" });
  assert.equal(inspectStrTrue.success, true);
  if (inspectStrTrue.success) {
    assert.deepEqual(inspectStrTrue.value, { includeCatalog: true });
  }

  const inspectStrFalse = await inspectSchema.validate({ includeCatalog: "false" });
  assert.equal(inspectStrFalse.success, true);
  if (inspectStrFalse.success) {
    assert.deepEqual(inspectStrFalse.value, { includeCatalog: false });
  }

  const inspectNull = await inspectSchema.validate({ includeCatalog: null });
  assert.equal(inspectNull.success, true);
  if (inspectNull.success) {
    assert.deepEqual(inspectNull.value, {});
  }

  for (const badInspect of [
    { includeCatalog: "invalid" },
    { includeCatalog: "yes" },
    { includeCatalog: "1" },
    { extra: true },
  ]) {
    const res = await inspectSchema.validate(badInspect);
    assert.equal(res.success, false);
  }

  assert.ok(updateSchema.validate !== undefined);
  const coercedWorkbench = await updateSchema.validate({
    operation: "patch",
    summary: "x",
    targetScope: null,
    expectedRevision: "3",
    componentId: null,
    payload: {
      kind: "workbench",
      open: "true",
      widthPx: "420",
      surface: {
        mode: "declarative",
        specVersion: "1",
        root: { type: "text", text: "hi" },
      },
    },
  });
  assert.equal(coercedWorkbench.success, true);
  if (coercedWorkbench.success) {
    assert.deepEqual(coercedWorkbench.value, {
      operation: "patch",
      summary: "x",
      expectedRevision: 3,
      payload: {
        kind: "workbench",
        open: true,
        widthPx: 420,
        surface: {
          mode: "declarative",
          specVersion: 1,
          root: { type: "text", text: "hi" },
        },
      },
    });
  }

  const clearWorkbench = await updateSchema.validate({
    operation: "patch",
    summary: "清空工作台",
    expectedRevision: null,
    payload: {
      kind: "workbench",
      workbenchId: null,
      intent: null,
      open: "false",
      quickActions: null,
      surface: null,
    },
  });
  assert.equal(clearWorkbench.success, true);
  if (clearWorkbench.success) {
    assert.deepEqual(clearWorkbench.value, {
      operation: "patch",
      summary: "清空工作台",
      payload: {
        kind: "workbench",
        open: false,
        quickActions: null,
        surface: null,
      },
    });
  }

  for (const multiWbCase of [
    {
      operation: "patch",
      summary: "新建独立评估工作台",
      payload: {
        kind: "workbench",
        workbenchId: "wb-eval",
        intent: "create",
        open: true,
        title: "面试评估",
        quickActions: [{ id: "qa-score", label: "汇总评分", prompt: "汇总当前候选人评分" }],
        surface: {
          mode: "declarative",
          specVersion: 1,
          root: { type: "stack", children: [] },
        },
      },
    },
    {
      operation: "patch",
      summary: "切换到已有工作台",
      payload: {
        kind: "workbench",
        workbenchId: "wb-eval",
        intent: "switch",
        open: true,
      },
    },
    {
      operation: "patch",
      summary: "删除旧工作台",
      payload: {
        kind: "workbench",
        workbenchId: "wb-old",
        intent: "delete",
      },
    },
  ] as const) {
    const res = await updateSchema.validate(multiWbCase);
    assert.equal(res.success, true);
  }

  const clearShellFields = await updateSchema.validate({
    operation: "patch",
    summary: "重置壳层覆盖",
    payload: JSON.stringify({
      kind: "shell",
      tokens: { "--accent": null },
      density: null,
      quickActions: null,
    }),
  });
  assert.equal(clearShellFields.success, true);
  if (clearShellFields.success) {
    assert.deepEqual(clearShellFields.value, {
      operation: "patch",
      summary: "重置壳层覆盖",
      payload: {
        kind: "shell",
        tokens: { "--accent": null },
        density: null,
        quickActions: null,
      },
    });
  }

  const doubleEncodedAct = await updateSchema.validate({
    operation: "act",
    componentId: "cand-table",
    action: "filter",
    args: JSON.stringify({ keyword: "rust" }),
    summary: null,
    payload: null,
  });
  assert.equal(doubleEncodedAct.success, true);
  if (doubleEncodedAct.success) {
    assert.deepEqual(doubleEncodedAct.value, {
      operation: "act",
      componentId: "cand-table",
      action: "filter",
      args: { keyword: "rust" },
    });
  }

  for (const invalidUpdate of [
    {
      operation: "patch",
      summary: "bad bool",
      payload: { kind: "workbench", open: "maybe" },
    },
    {
      operation: "patch",
      summary: "bad width",
      payload: { kind: "workbench", widthPx: "420px" },
    },
    {
      operation: "patch",
      summary: "negative revision",
      expectedRevision: -1,
      payload: { kind: "shell" },
    },
    {
      operation: "patch",
      summary: "delete without workbenchId",
      expectedRevision: 2,
      payload: { kind: "workbench", intent: "delete" },
    },
    {
      operation: "patch",
      summary: "delete with null workbenchId",
      expectedRevision: 2,
      payload: { kind: "workbench", intent: "delete", workbenchId: null },
    },
    {
      operation: "patch",
      summary: "delete with blank workbenchId",
      expectedRevision: 2,
      payload: { kind: "workbench", intent: "delete", workbenchId: "   " },
    },
    {
      operation: "patch",
      summary: "switch with null workbenchId",
      payload: { kind: "workbench", intent: "switch", workbenchId: null },
    },
    {
      operation: "act",
      expectedRevision: "3.5",
      componentId: "cand-table",
      action: "filter",
    },
    {
      operation: "act",
      componentId: "cand-table",
      action: "filter",
      args: "{broken-json",
    },
  ]) {
    const res = await updateSchema.validate(invalidUpdate);
    assert.equal(res.success, false);
  }

  assert.equal(clientUiInspectInputSchema.safeParse({}).success, true);

  assert.equal(
    clientUiUpdateInputSchema.safeParse({
      operation: "patch",
      summary: "切换紧凑布局",
      payload: { kind: "shell", density: "compact" },
    }).success,
    true,
  );
  assert.equal(
    clientUiUpdateInputSchema.safeParse({
      operation: "patch",
      summary: "清空工作台",
      payload: { kind: "workbench", open: false, surface: null },
    }).success,
    true,
  );
  assert.equal(
    clientUiUpdateInputSchema.safeParse({
      operation: "patch",
      payload: { kind: "shell", density: "compact" },
    }).success,
    false,
  );
  assert.equal(
    clientUiUpdateInputSchema.safeParse({
      operation: "patch",
      summary: "带了 act 字段",
      payload: { kind: "shell" },
      componentId: "bad",
    }).success,
    false,
  );
  assert.equal(
    clientUiUpdateInputSchema.safeParse({
      operation: "act",
      componentId: "cand-table",
      action: "sort",
      args: { column: "score" },
    }).success,
    true,
  );
  assert.equal(
    clientUiUpdateInputSchema.safeParse({
      operation: "act",
      componentId: "cand-table",
    }).success,
    false,
  );
});

test("buildClientUiToolset coordinates read/write locks, preserves rejected issues and degrades when unavailable", async () => {
  const registry = new ToolRegistry();
  const coordinator = new ToolExecutionCoordinator();
  let available = true;
  const events: string[] = [];
  const capturedOperations: ClientUiOperation[] = [];
  let releaseFirstInspect: (() => void) | undefined;

  const toolset = buildClientUiToolset(
    {
      sessionId: "sess-ui-1",
      isAvailable: () => available,
      request: async (operation: ClientUiOperation): Promise<ClientUiRequestResult> => {
        capturedOperations.push(operation);
        if (operation.operation === "snapshot") {
          events.push("inspect:start");
          if (events.filter((entry) => entry === "inspect:start").length === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstInspect = resolve;
            });
          }
          events.push("inspect:end");
          return {
            status: "ok",
            revision: 1,
            snapshot: {
              capabilities: {
                shellTokens: ["--accent"],
                workbenchModes: ["declarative"],
              },
              shell: {},
              workbench: { open: false },
            },
          };
        }
        events.push("update:run");
        return {
          status: "rejected",
          reason: "未知积木字段",
          issues: [{ path: "payload.surface.root.columns", message: "Expected array" }],
        };
      },
    },
    registry,
    coordinator,
  );

  assert.equal(toolset.inspectId, "roll__client_ui_inspect");
  assert.equal(toolset.updateId, "roll__client_ui_update");
  assert.equal(registry.resolve(toolset.inspectId)?.annotations?.readOnlyHint, true);
  assert.equal(registry.resolve(toolset.updateId)?.annotations?.readOnlyHint, undefined);

  const inspectTool = toolset.tools[toolset.inspectId];
  const updateTool = toolset.tools[toolset.updateId];
  assert.ok(inspectTool?.execute !== undefined && updateTool?.execute !== undefined);

  coordinator.finishTurn();

  const p1 = Promise.resolve(
    inspectTool.execute(
      { includeCatalog: true },
      {
        toolCallId: "c1",
        messages: [],
        context: undefined,
        abortSignal: new AbortController().signal,
      },
    ),
  ) as Promise<NormalizedToolResult>;
  const p2 = Promise.resolve(
    inspectTool.execute(
      { includeCatalog: false },
      {
        toolCallId: "c2",
        messages: [],
        context: undefined,
        abortSignal: new AbortController().signal,
      },
    ),
  ) as Promise<NormalizedToolResult>;
  const p3 = Promise.resolve(
    updateTool.execute(
      {
        operation: "patch",
        summary: "更新工作台表格",
        expectedRevision: 1,
        payload: {
          kind: "workbench",
          open: true,
          surface: {
            mode: "declarative",
            specVersion: 1,
            root: { type: "Table", columns: "bad" },
          },
        },
      },
      {
        toolCallId: "c3",
        messages: [],
        context: undefined,
        abortSignal: new AbortController().signal,
      },
    ),
  ) as Promise<NormalizedToolResult>;

  await new Promise((resolve) => setTimeout(resolve, 15));
  // Both read-locked inspect calls start concurrently while write-locked update waits.
  assert.deepEqual(events.slice(0, 2), ["inspect:start", "inspect:start"]);
  assert.equal(events.includes("update:run"), false);

  releaseFirstInspect?.();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  coordinator.finishTurn();

  assert.equal(r1.isError, false);
  assert.deepEqual(r1.outcome, { kind: "success" });
  assert.equal(r2.isError, false);
  assert.deepEqual(r2.outcome, { kind: "success" });
  assert.equal(r3.isError, true);
  assert.deepEqual(r3.outcome, { kind: "invalid_input", reason: "未知积木字段" });
  assert.equal(events.at(-1), "update:run");
  const capturedPatch = capturedOperations.find((entry) => entry.operation === "patch");
  assert.equal(capturedPatch?.expectedRevision, 1);
  assert.deepEqual(r3.model, {
    type: "error-json",
    value: {
      status: "rejected",
      reason: "未知积木字段",
      issues: [{ path: "payload.surface.root.columns", message: "Expected array" }],
    },
  });

  const actOut = (await updateTool.execute(
    {
      operation: "act",
      expectedRevision: 2,
      componentId: "cand-table",
      action: "selectRow",
      args: { rowId: "cand-1" },
    },
    {
      toolCallId: "c-act",
      messages: [],
      context: undefined,
      abortSignal: new AbortController().signal,
    },
  )) as NormalizedToolResult;
  coordinator.finishTurn();
  assert.equal(actOut.isError, true);
  assert.equal(actOut.outcome.kind, "invalid_input");
  const capturedAct = capturedOperations.find((entry) => entry.operation === "act");
  assert.equal(capturedAct?.expectedRevision, 2);

  available = false;
  const unavailableOut = (await inspectTool.execute(
    {},
    {
      toolCallId: "c4",
      messages: [],
      context: undefined,
      abortSignal: new AbortController().signal,
    },
  )) as NormalizedToolResult;
  assert.equal(unavailableOut.isError, true);
  assert.deepEqual(unavailableOut.outcome, {
    kind: "tool_failed",
    reason: "当前客户端不再支持界面定制与工作台操作请求",
  });
  assert.equal(unavailableOut.model.type, "error-json");
  assert.deepEqual(unavailableOut.model.value, {
    status: "unavailable",
    reason: "当前客户端不再支持界面定制与工作台操作请求",
  });
});
