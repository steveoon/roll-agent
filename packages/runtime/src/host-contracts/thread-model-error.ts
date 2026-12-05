export const THREAD_MODEL_ERROR_REASONS = [
  "revision-conflict",
  "config-changed",
  "model-unavailable",
  "effort-unsupported",
  "compaction-effort-incompatible",
  "unavailable",
] as const;

export type ThreadModelErrorReason = (typeof THREAD_MODEL_ERROR_REASONS)[number];

export class ThreadModelError extends Error {
  readonly reason: ThreadModelErrorReason;
  constructor(reason: ThreadModelErrorReason, message?: string) {
    super(message ?? `Conversation model selection: ${reason}`);
    this.reason = reason;
  }
}
