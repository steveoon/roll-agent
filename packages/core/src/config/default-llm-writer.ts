import {
  ConfigApplicationService,
  createConfigPatches,
  type ConfigApplicationServiceOptions,
} from "./application-service.ts";

import type { ThinkingLevel } from "../llm/thinking-levels.ts";

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function writeDefaultLlm(
  choice: {
    readonly provider: string;
    readonly model: string;
    readonly chatgptAccountId?: string;
    readonly thinkingLevel?: ThinkingLevel;
  },
  options: ConfigApplicationServiceOptions = {},
): { readonly configPath: string } {
  const service = new ConfigApplicationService(options);
  const snapshot = service.readForRepair();
  const current = snapshot.persisted;
  const llm = isPlainRecord(current.llm) ? current.llm : {};
  const runtime = isPlainRecord(current.runtime) ? { ...current.runtime } : {};
  if (choice.thinkingLevel !== undefined) runtime.thinkingLevel = choice.thinkingLevel;
  if (choice.provider === "chatgpt" || choice.provider === "lmstudio") {
    if (choice.provider !== "chatgpt") {
      delete runtime.chatgptAccountId;
    }
    const next = {
      ...current,
      runtime: {
        ...runtime,
        provider: choice.provider,
        model: choice.model,
        ...(choice.provider === "chatgpt" && choice.chatgptAccountId
          ? { chatgptAccountId: choice.chatgptAccountId }
          : {}),
      },
    };
    service.savePatches(createConfigPatches(current, next), snapshot.revision);
    return { configPath: snapshot.configPath };
  }
  delete runtime.provider;
  delete runtime.model;
  const withoutRuntime = { ...current };
  delete withoutRuntime.runtime;
  const next = {
    ...withoutRuntime,
    llm: { ...llm, defaultProvider: choice.provider, defaultModel: choice.model },
    ...(Object.keys(runtime).length > 0 ? { runtime } : {}),
  };
  service.savePatches(createConfigPatches(current, next), snapshot.revision);
  return { configPath: snapshot.configPath };
}
