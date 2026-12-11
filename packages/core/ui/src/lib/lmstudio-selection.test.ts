import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearLmStudioChatSelection,
  DEFAULT_LM_STUDIO_BASE_URL,
  inspectLmStudioProbePlan,
  normalizeDraftLmStudioBaseUrl,
  normalizeLmStudioBaseUrlInDraft,
  selectLmStudioChat,
  setLmStudioApiKey,
  setLmStudioBaseUrl,
} from "./lmstudio-selection.ts";
import { getAtPath } from "./config-value.ts";

test("local preset works without injecting an unresolved token placeholder, clears subscription account, and preserves cloud defaults", () => {
  const llm = {
    defaultProvider: "openai",
    providers: { lmstudio: { baseUrl: "http://localhost:3456", apiKey: `\${CUSTOM_TOKEN}` } },
  };
  const draft = {
    llm,
    runtime: { provider: "chatgpt", chatgptAccountId: "acc-1", thinkingLevel: "max", model: "sub" },
  };
  const selected = selectLmStudioChat(draft, "instance");
  assert.equal(
    getAtPath(selected, ["llm", "providers", "lmstudio", "baseUrl"]),
    "http://localhost:3456/v1",
  );
  assert.equal(getAtPath(selected, ["llm", "providers", "lmstudio", "apiKey"]), `\${CUSTOM_TOKEN}`);
  assert.equal(getAtPath(selected, ["llm", "defaultProvider"]), "openai");
  assert.deepEqual(selected["runtime"], {
    provider: "lmstudio",
    model: "instance",
    thinkingLevel: "max",
  });

  const cleared = clearLmStudioChatSelection(selected);
  assert.equal(getAtPath(cleared, ["runtime", "provider"]), undefined);
  assert.equal(getAtPath(cleared, ["runtime", "model"]), undefined);
  assert.equal(getAtPath(cleared, ["llm", "providers", "lmstudio", "apiKey"]), `\${CUSTOM_TOKEN}`);

  const automatic = selectLmStudioChat({}, "auto");
  assert.equal(
    getAtPath(automatic, ["llm", "providers", "lmstudio", "baseUrl"]),
    DEFAULT_LM_STUDIO_BASE_URL,
  );
  assert.equal(getAtPath(automatic, ["llm", "providers", "lmstudio", "apiKey"]), undefined);
  assert.equal(getAtPath(automatic, ["runtime", "model"]), "auto");
});

test("inline connection fields normalize loopback URLs, manage API tokens, and support immediate loopback probing", () => {
  assert.equal(normalizeDraftLmStudioBaseUrl("http://127.0.0.1:1234"), DEFAULT_LM_STUDIO_BASE_URL);
  assert.deepEqual(inspectLmStudioProbePlan({}, {}), {
    canProbe: true,
    request: { baseUrl: DEFAULT_LM_STUDIO_BASE_URL },
  });

  let draft = setLmStudioBaseUrl({}, "http://localhost:2345");
  draft = normalizeLmStudioBaseUrlInDraft(draft);
  assert.equal(
    getAtPath(draft, ["llm", "providers", "lmstudio", "baseUrl"]),
    "http://localhost:2345/v1",
  );

  // Entering an unsaved API token on loopback still probes immediately via POST payload
  draft = setLmStudioApiKey(draft, "draft-secret");
  assert.deepEqual(inspectLmStudioProbePlan(draft, {}), {
    canProbe: true,
    request: { baseUrl: "http://localhost:2345/v1", apiKey: "draft-secret" },
  });

  // Clearing both fields when inactive removes the empty provider entry cleanly
  draft = setLmStudioApiKey(draft, undefined);
  draft = setLmStudioBaseUrl(draft, "");
  assert.equal(getAtPath(draft, ["llm", "providers", "lmstudio"]), undefined);

  // Saved LAN entry unchanged -> uses saved server connection without request override
  const savedLan = {
    llm: { providers: { lmstudio: { baseUrl: "http://192.168.1.10:1234/v1" } } },
  };
  assert.deepEqual(inspectLmStudioProbePlan(savedLan, savedLan), { canProbe: true });

  // Editing token on a saved custom loopback port must keep targeting that port, never 1234
  const savedCustomLoopback = {
    llm: { providers: { lmstudio: { baseUrl: "http://127.0.0.1:2345/v1" } } },
  };
  assert.deepEqual(inspectLmStudioProbePlan(savedCustomLoopback, savedCustomLoopback), {
    canProbe: true,
  });
  const customWithEnvToken = setLmStudioApiKey(savedCustomLoopback, "$" + "{LM_API_TOKEN}");
  assert.deepEqual(inspectLmStudioProbePlan(customWithEnvToken, savedCustomLoopback), {
    canProbe: true,
    request: { baseUrl: "http://127.0.0.1:2345/v1", apiKey: "$" + "{LM_API_TOKEN}" },
  });
  const savedCustomWithSecret = {
    llm: {
      providers: {
        lmstudio: {
          baseUrl: "http://127.0.0.1:2345/v1",
          apiKey: "__ROLL_UI_KEEP_EXISTING_SECRET__",
        },
      },
    },
  };
  const customClearedSecret = setLmStudioApiKey(savedCustomWithSecret, undefined);
  assert.deepEqual(inspectLmStudioProbePlan(customClearedSecret, savedCustomWithSecret), {
    canProbe: true,
    request: { baseUrl: "http://127.0.0.1:2345/v1", apiKey: "" },
  });

  // Editing token on a saved LAN URL must block immediate probing instead of falling back to localhost:1234
  const lanWithEnvToken = setLmStudioApiKey(savedLan, "$" + "{LM_API_TOKEN}");
  assert.equal(inspectLmStudioProbePlan(lanWithEnvToken, savedLan).canProbe, false);

  // Unsaved LAN entry -> requires save first
  const unsavedLan = inspectLmStudioProbePlan(savedLan, {});
  assert.equal(unsavedLan.canProbe, false);
});
