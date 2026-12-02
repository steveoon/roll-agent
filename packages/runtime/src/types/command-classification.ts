import type { ToolAnnotations } from "./policy.ts";

export const COMMAND_CLASSIFICATIONS = [
  "known-safe",
  "dangerous",
  "workspace-escape",
  "unknown",
] as const;
export type CommandClassification = (typeof COMMAND_CLASSIFICATIONS)[number];

export function isCommandClassification(value: unknown): value is CommandClassification {
  return (
    typeof value === "string" && (COMMAND_CLASSIFICATIONS as readonly string[]).includes(value)
  );
}

export interface CommandClassifier {
  classify(command: string, workdir: string): CommandClassification;
}

export const unknownCommandClassifier: CommandClassifier = {
  classify: () => "unknown",
};

export function withoutKnownSafeClassification(inner: CommandClassifier): CommandClassifier {
  return {
    classify(command: string, workdir: string): CommandClassification {
      const verdict = inner.classify(command, workdir);
      return verdict === "dangerous" || verdict === "workspace-escape" ? verdict : "unknown";
    },
  };
}

export const CLASSIFICATION_ANNOTATIONS: Record<CommandClassification, ToolAnnotations> = {
  "known-safe": { readOnlyHint: true },
  dangerous: { destructiveHint: true },
  "workspace-escape": { readOnlyHint: false, escapesWorkspaceHint: true },
  unknown: { readOnlyHint: false },
};
