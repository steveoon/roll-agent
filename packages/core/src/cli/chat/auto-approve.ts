import type { AgentSession, ThreadDerivedFrom, ThreadOrigin } from "@roll-agent/runtime";

export interface ThreadLineageRecord {
  readonly origin?: ThreadOrigin;
  readonly derivedFrom?: ThreadDerivedFrom;
}

export interface ThreadLineageStore {
  getThread?(threadId: string): ThreadLineageRecord | undefined;
}

export type SessionWithLineage = Pick<AgentSession, "id"> &
  Partial<Pick<AgentSession, "getOrigin" | "getDerivedFrom">>;

export function hasScheduledThreadLineage(
  session: SessionWithLineage,
  store?: ThreadLineageStore,
): boolean {
  if (session.getOrigin?.()?.kind === "scheduled") {
    return true;
  }
  if (session.getDerivedFrom?.()?.origin.kind === "scheduled") {
    return true;
  }
  const record = store?.getThread?.(session.id);
  if (record?.origin?.kind === "scheduled") {
    return true;
  }
  if (record?.derivedFrom?.origin.kind === "scheduled") {
    return true;
  }
  return false;
}

export function resolveSessionAutoApprove(
  configuredAutoApprove: boolean,
  session: SessionWithLineage,
  store?: ThreadLineageStore,
): boolean {
  if (!configuredAutoApprove) {
    return false;
  }
  return !hasScheduledThreadLineage(session, store);
}
