import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  approveBrowserAction,
  createBrowserActionApprovalRequest,
  resetBrowserActionApprovalsForTests,
} from "./browser-action-approval.ts";
import {
  resetDesktopBrowserSessionsForTests,
  runWithDesktopBrowserContext,
} from "./desktop-browser-session.ts";
import {
  approveToolAction,
  createToolActionApprovalRequest,
  isToolActionApprovalValid,
  resetToolActionApprovalsForTests,
} from "./tool-action-approval.ts";
import {
  consumePreparedReply,
  inspectPreparedReply,
  resetPreparedReplyStoreForTests,
  savePreparedReply,
  setPreparedReplyJudgement,
} from "./reply-authority/prepared-reply-store.ts";
import { PreparedReplyFallbackReasons } from "./reply-authority/prepared-reply-decision.ts";

afterEach(() => {
  resetBrowserActionApprovalsForTests();
  resetToolActionApprovalsForTests();
  resetPreparedReplyStoreForTests();
  resetDesktopBrowserSessionsForTests();
});

const original = {
  kind: "instance",
  tool: "zhipin_send_prepared_reply",
  scopeId: "host-generation",
  instanceId: "a",
  bindingId: "task",
  resourceId: "partition",
  trackingAgentId: "account-A",
};

function inThread<T>(threadId: string, run: () => T, authToken = "roll-call-v1.test") {
  return runWithDesktopBrowserContext(
    {
      desktopBrowser: {
        bridgeUrl: "http://127.0.0.1:31234",
        authToken,
        threadId,
        turnId: "turn",
      },
    },
    async () => run(),
  );
}

const reply = {
  signedEnvelope: "signed",
  suggestedReply: "Hello",
  stage: "greeting",
  confidence: 0.9,
  expiresAt: 4_102_444_800,
};
const subject = { tool: "browser_workflow_set_status", target: "id:version", digest: "digest" };
const details = { action: "type", target: "@e1", reason: "action_policy_confirm" };
const ref = { pageId: "page-1", snapshotId: "snap-1", text: "private", clear: false };

test("Desktop approvals are scoped even when a global workflow or identical ref is reused", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(original));
  const { tool, action } = await inThread("one", () => ({
    tool: createToolActionApprovalRequest(subject, 60_000),
    action: createBrowserActionApprovalRequest(details, Date.now(), ref),
  }));
  assert.doesNotMatch(JSON.stringify(action), /private|refDigest/);
  const toolInput = { approval: tool.retryInput.toolActionApproval, subject };
  const actionInput = { approval: action.retryInput.browserActionApproval, details };
  const reject = () => {
    assert.equal(isToolActionApprovalValid(toolInput), false);
    assert.equal(approveToolAction(toolInput), false);
    assert.equal(approveBrowserAction(actionInput, ref), false);
  };
  reject();
  await inThread("two", reject);
  await inThread("one", () => {
    for (const edit of [
      { pageId: "other" },
      { snapshotId: "other" },
      { text: "changed" },
      { clear: true },
    ]) {
      assert.equal(approveBrowserAction(actionInput, { ...ref, ...edit }), false);
    }
    assert.equal(approveBrowserAction(actionInput), false);
    assert.equal(approveBrowserAction(actionInput, ref), true);
    assert.equal(approveToolAction(toolInput), true);
    reject();
  });

  const external = createToolActionApprovalRequest(subject, 60_000);
  const externalInput = { approval: external.retryInput.toolActionApproval, subject };
  assert.equal(await inThread("one", () => approveToolAction(externalInput)), false);
  assert.equal(approveToolAction(externalInput), true);
});

test("foreign callers cannot inspect, change or consume a pending reply", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(original));
  const { preparedReplyId: id } = await inThread("one", () => savePreparedReply(reply));
  const judgement = {
    kind: "fallback",
    source: "service_recommended_fallback",
    recommendedOption: "option_1",
    reason: PreparedReplyFallbackReasons.RUBRIC_FETCH_FAILED,
  } as const;
  const reject = () => {
    const missing = { ok: false, reason: "not_found" };
    assert.deepEqual(inspectPreparedReply(id), missing);
    assert.deepEqual(setPreparedReplyJudgement(id, judgement), missing);
    assert.deepEqual(consumePreparedReply(id), missing);
  };
  reject();
  await inThread("two", reject);
  await inThread("one", () => {
    const result = consumePreparedReply(id);
    assert.ok(result.ok);
    assert.equal(result.record.judgement, undefined);
    assert.deepEqual(consumePreparedReply(id), { ok: false, reason: "consumed" });
  });
});

test("rotating grants retain only the same generation, instance and task binding", async (t) => {
  let grant = original;
  t.mock.method(globalThis, "fetch", async () => Response.json(grant));
  let serial = 0;
  const run = <T>(fn: () => T) => inThread("same", fn, "roll-call-v1." + String(++serial));
  const { id, approval } = await run(() => ({
    id: savePreparedReply(reply).preparedReplyId,
    approval: createBrowserActionApprovalRequest(details, Date.now(), ref).retryInput
      .browserActionApproval,
  }));
  const check = () => [
    consumePreparedReply(id).ok,
    approveBrowserAction({ approval, details }, ref),
  ];
  for (const change of [
    { instanceId: "b" },
    { scopeId: "next-generation" },
    { bindingId: "new-task" },
    { trackingAgentId: "account-B" },
  ]) {
    grant = { ...original, ...change };
    assert.deepEqual(await run(check), [false, false]);
  }
  grant = { ...original, tool: "zhipin_read_messages" };
  assert.equal(await run(() => approveBrowserAction({ approval, details }, ref)), false);
  grant = original;
  assert.deepEqual(await run(check), [true, true]);
  assert.deepEqual(await run(check), [false, false]);
});
