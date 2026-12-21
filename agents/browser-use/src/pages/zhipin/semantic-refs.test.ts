import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { BrowserRuntimeConfigSchema } from "@roll-agent/browser";
import { BrowserInstancePool, runWithBrowserInstance } from "../../browser-instance-pool.ts";
import {
  resetDesktopBrowserSessionsForTests,
  runWithDesktopBrowserContext,
} from "../../desktop-browser-session.ts";
import { BrowserInstancesConfigSchema } from "../../runtime-config.ts";
import { setRuntimeStateForTests } from "../../runtime-holder.ts";
import {
  buildZhipinCandidateRef,
  buildZhipinRecommendJobRef,
  clearZhipinCandidateRefsForTests,
  clearZhipinRecommendJobRefsForTests,
  rememberZhipinCandidateRefs,
  rememberZhipinRecommendJobRefs,
  parseZhipinCandidateRef,
  parseZhipinRecommendJobRef,
  resolveZhipinCandidateIndex,
  resolveZhipinCandidateIndices,
  resolveZhipinCandidateRefTarget,
  resolveZhipinCandidateTargets,
  resolveZhipinRecommendJobRefTarget,
  isZhipinCandidateTargetCurrent,
} from "./semantic-refs.ts";

afterEach(() => {
  setRuntimeStateForTests({});
  resetDesktopBrowserSessionsForTests();
  clearZhipinCandidateRefsForTests();
  clearZhipinRecommendJobRefsForTests();
});

describe("zhipin semantic refs", () => {
  it("builds 1-based candidate refs from 0-based indices", () => {
    assert.equal(buildZhipinCandidateRef(0), "@c1");
    assert.equal(buildZhipinCandidateRef(12), "@c13");
  });

  it("parses candidate refs back to 0-based indices", () => {
    assert.equal(parseZhipinCandidateRef("@c1"), 0);
    assert.equal(parseZhipinCandidateRef("c2"), 1);
    assert.equal(parseZhipinCandidateRef("@C10"), 9);
  });

  it("builds and parses 1-based recommend job refs", () => {
    assert.equal(buildZhipinRecommendJobRef(0), "@j1");
    assert.equal(buildZhipinRecommendJobRef(7), "@j8");
    assert.equal(parseZhipinRecommendJobRef("@j1"), 0);
    assert.equal(parseZhipinRecommendJobRef("J3"), 2);
    assert.equal(parseZhipinRecommendJobRef("@j0"), undefined);
  });

  it("rejects invalid candidate refs", () => {
    assert.equal(parseZhipinCandidateRef("@c0"), undefined);
    assert.equal(parseZhipinCandidateRef("@x1"), undefined);
  });

  it("prefers explicit index when both index and candidateRef are provided", () => {
    assert.equal(resolveZhipinCandidateIndex({ index: 3, candidateRef: "@c1" }), 3);
  });

  it("resolves and deduplicates mixed indices and refs", () => {
    rememberZhipinCandidateRefs([0, 1, 2].map((index) => ({ index, candidateId: String(index) })));
    assert.deepEqual(
      resolveZhipinCandidateIndices({ indices: [0], candidateRefs: ["@c1", "@c3"] }),
      [0, 2],
    );
  });

  it("remembers candidate refs by output order while keeping the actionable DOM index", () => {
    const targets = rememberZhipinCandidateRefs([
      { index: 0, candidateId: "candidate-a", name: "候选人 A" },
      { index: 0, candidateId: "candidate-b", name: "候选人 B" },
    ]);

    assert.deepEqual(
      targets.map((target) => target.candidateRef),
      ["@c1", "@c2"],
    );
    assert.deepEqual(resolveZhipinCandidateRefTarget("@c2"), {
      index: 0,
      candidateId: "candidate-b",
      name: "候选人 B",
      candidateRef: "@c2",
    });
    assert.deepEqual(resolveZhipinCandidateIndices({ candidateRefs: ["@c1", "@c2"] }), [0, 0]);
    assert.deepEqual(
      resolveZhipinCandidateTargets({ indices: [0], candidateRefs: ["@c2", "c2"] }),
      [targets[1]],
    );
    assert.throws(
      () => resolveZhipinCandidateTargets({ indices: [1], candidateRefs: ["@c2"] }),
      /冲突/,
    );
  });

  it("remembers recommend job refs by output order and rejects stale refs", () => {
    const targets = rememberZhipinRecommendJobRefs([
      {
        index: 0,
        value: "job-a",
        label: "服务员 _ 上海 5-6K",
        isCurrent: true,
      },
      {
        index: 1,
        value: "job-b",
        label: "后厨 _ 上海 6-7K",
        isCurrent: false,
      },
    ]);

    assert.deepEqual(
      targets.map((target) => target.jobRef),
      ["@j1", "@j2"],
    );
    assert.deepEqual(resolveZhipinRecommendJobRefTarget("@j2"), {
      index: 1,
      value: "job-b",
      label: "后厨 _ 上海 6-7K",
      isCurrent: false,
      jobRef: "@j2",
    });

    clearZhipinRecommendJobRefsForTests();
    assert.throws(() => resolveZhipinRecommendJobRefTarget("@j2"), /已过期/);
  });

  it("rejects missing, empty and replaced identities without converting refs to positions", () => {
    assert.equal(resolveZhipinCandidateIndex({ index: 2 }), 2);
    assert.deepEqual(resolveZhipinCandidateIndices({ indices: [3, 0] }), [3, 0]);
    assert.throws(() => resolveZhipinCandidateIndex({ candidateRef: "@c1" }), /已过期/);
    rememberZhipinCandidateRefs([
      { index: 1, candidateId: "" },
      { index: 2, candidateId: "a", name: "同名" },
    ]);
    assert.throws(() => resolveZhipinCandidateRefTarget("@c1"), /已过期/);
    const target = resolveZhipinCandidateRefTarget("@c2");
    assert.equal(isZhipinCandidateTargetCurrent(target, { candidateId: "", name: "同名" }), false);
    rememberZhipinCandidateRefs([]);
    assert.throws(() => resolveZhipinCandidateIndices({ candidateRefs: ["@c2"] }), /已过期/);
  });

  it("isolates Desktop bindings, generations and threads from actual external bundles", async (t) => {
    const pool = new BrowserInstancePool(
      BrowserRuntimeConfigSchema.parse({}),
      BrowserInstancesConfigSchema.parse({
        defaultInstance: "a",
        instances: {
          a: { cdpPort: 9222, userDataDir: "/tmp/semantic-a" },
          b: { cdpPort: 9223, userDataDir: "/tmp/semantic-b" },
        },
      }),
    );
    setRuntimeStateForTests({ instancePool: pool });
    function remember(id: string) {
      rememberZhipinCandidateRefs([{ index: 7, candidateId: id }]);
      rememberZhipinRecommendJobRefs([{ index: 5, value: id, label: id, isCurrent: true }]);
    }
    function verify(id?: string) {
      if (!id) {
        assert.throws(() => resolveZhipinCandidateRefTarget("@c1"), /已过期/);
        assert.throws(() => resolveZhipinRecommendJobRefTarget("@j1"), /已过期/);
        return;
      }
      assert.equal(resolveZhipinCandidateRefTarget("@c1").candidateId, id);
      assert.equal(resolveZhipinRecommendJobRefTarget("@j1").value, id);
      assert.equal(resolveZhipinCandidateIndex({ candidateRef: "@c1" }), 7);
    }
    const grants = new Map<string, unknown>();
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const token = new Headers(init.headers).get("authorization");
      return Response.json(grants.get(token ?? ""));
    });
    const desktop = (
      run: () => void,
      {
        instanceId = "a",
        scopeId = "generation",
        threadId = "chat",
        bindingId = "task",
        legacy = false,
      } = {},
    ) => {
      const authToken = legacy ? "old" : "roll-call-v1." + String(grants.size);
      grants.set("Bearer " + authToken, {
        kind: "instance",
        tool: "zhipin_get_candidate_list",
        scopeId,
        instanceId,
        bindingId,
        resourceId: instanceId,
      });
      return runWithDesktopBrowserContext(
        {
          desktopBrowser: {
            threadId,
            authToken,
            bridgeUrl: "http://127.0.0.1:31234",
            turnId: "turn-" + String(grants.size),
          },
        },
        async () => run(),
      );
    };

    await desktop(() => remember("desktop-a"));
    verify();
    await runWithBrowserInstance("a", async () => remember("external-a"));
    await runWithBrowserInstance("b", async () => {
      verify();
      remember("external-b");
    });
    await desktop(
      () => {
        verify();
        remember("desktop-b");
      },
      { instanceId: "b" },
    );
    await desktop(() => verify("desktop-a"));
    for (const change of [
      { threadId: "other" },
      { scopeId: "new" },
      { bindingId: "new" },
      { legacy: true },
    ]) {
      await desktop(() => {
        verify();
        remember("other");
      }, change);
    }
    await desktop(() => verify("desktop-a"));
    await desktop(() => verify("desktop-b"), { instanceId: "b" });
    await runWithBrowserInstance("a", async () => verify("external-a"));
    await runWithBrowserInstance("b", async () => verify("external-b"));
    resetDesktopBrowserSessionsForTests();
    await desktop(() => verify());
    verify("external-a");
  });
});
