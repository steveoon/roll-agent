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

const MAX_LINEAGE_DEPTH = 32;

export function hasScheduledThreadLineage(
  session: SessionWithLineage,
  store?: ThreadLineageStore,
): boolean {
  if (session.getOrigin?.()?.kind === "scheduled") {
    return true;
  }
  const directDerived = session.getDerivedFrom?.();
  if (directDerived?.origin.kind === "scheduled") {
    return true;
  }
  if (store?.getThread === undefined) {
    return false;
  }
  const visited = new Set<string>();
  const queue: string[] = [session.id];
  if (directDerived?.threadId !== undefined) {
    queue.push(directDerived.threadId);
  }
  while (queue.length > 0 && visited.size < MAX_LINEAGE_DEPTH) {
    const threadId = queue.shift();
    if (threadId === undefined || visited.has(threadId)) continue;
    visited.add(threadId);
    const record = store.getThread(threadId);
    if (record === undefined) continue;
    if (record.origin?.kind === "scheduled" || record.derivedFrom?.origin.kind === "scheduled") {
      return true;
    }
    if (record.derivedFrom?.threadId !== undefined && !visited.has(record.derivedFrom.threadId)) {
      queue.push(record.derivedFrom.threadId);
    }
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
