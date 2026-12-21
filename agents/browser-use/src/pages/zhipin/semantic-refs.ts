import { getActiveDesktopBrowserRequest } from "../../desktop-browser-session.ts";
import { getBrowserInstancePoolOrUndefined } from "../../runtime-holder.ts";

export const ZHIPIN_CANDIDATE_REF_PREFIX = "@c" as const;
export const ZHIPIN_RECOMMEND_JOB_REF_PREFIX = "@j" as const;
const LEGACY_SEMANTIC_REF_SCOPE = {};

export const ZHIPIN_CANDIDATE_REF_PATTERN = /^@?c([1-9]\d*)$/i;
export const ZHIPIN_RECOMMEND_JOB_REF_PATTERN = /^@?j([1-9]\d*)$/i;

export interface ZhipinCandidateRefSource {
  readonly index: number;
  readonly candidateId: string;
  readonly name?: string;
}

export interface ZhipinCandidateRefTarget extends ZhipinCandidateRefSource {
  readonly candidateRef: string;
}

export interface ZhipinRecommendJobRefSource {
  readonly index: number;
  readonly value: string;
  readonly label: string;
  readonly isCurrent: boolean;
}

export interface ZhipinRecommendJobRefTarget extends ZhipinRecommendJobRefSource {
  readonly jobRef: string;
}

// Each Desktop context manager belongs to one trusted scopeKey. Weak keys let its
// cached targets expire with the session LRU, even if the same key is later reopened.
let latestCandidateRefTargetsByScope = new WeakMap<object, Map<string, ZhipinCandidateRefTarget>>();
let latestRecommendJobRefTargetsByScope = new WeakMap<
  object,
  Map<string, ZhipinRecommendJobRefTarget>
>();

export function buildZhipinCandidateRef(index: number): string {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error("候选人索引必须是从 0 开始的非负整数");
  }

  return `${ZHIPIN_CANDIDATE_REF_PREFIX}${String(index + 1)}`;
}

export function buildZhipinRecommendJobRef(index: number): string {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error("岗位索引必须是从 0 开始的非负整数");
  }

  return `${ZHIPIN_RECOMMEND_JOB_REF_PREFIX}${String(index + 1)}`;
}

export function parseZhipinCandidateRef(ref: string): number | undefined {
  const match = ZHIPIN_CANDIDATE_REF_PATTERN.exec(ref.trim());
  const rawOrdinal = match?.[1];
  if (!rawOrdinal) {
    return undefined;
  }

  const ordinal = Number(rawOrdinal);
  return Number.isInteger(ordinal) ? ordinal - 1 : undefined;
}

export function parseZhipinRecommendJobRef(ref: string): number | undefined {
  const match = ZHIPIN_RECOMMEND_JOB_REF_PATTERN.exec(ref.trim());
  const rawOrdinal = match?.[1];
  if (!rawOrdinal) {
    return undefined;
  }

  const ordinal = Number(rawOrdinal);
  return Number.isInteger(ordinal) ? ordinal - 1 : undefined;
}

export function resolveZhipinCandidateIndex(input: {
  readonly index?: number | undefined;
  readonly candidateRef?: string | undefined;
}): number {
  if (input.index !== undefined) {
    if (!Number.isInteger(input.index) || input.index < 0) {
      throw new Error("index 必须是从 0 开始的非负整数");
    }
    return input.index;
  }

  if (input.candidateRef === undefined) {
    throw new Error("必须提供 index 或 candidateRef");
  }

  return resolveZhipinCandidateRefTarget(input.candidateRef).index;
}

export function resolveZhipinCandidateIndices(input: {
  readonly indices?: readonly number[] | undefined;
  readonly candidateRefs?: readonly string[] | undefined;
}): number[] {
  return resolveZhipinCandidateTargets(input).map((target) => target.index);
}

export function rememberZhipinCandidateRefs(
  candidates: readonly ZhipinCandidateRefSource[],
): ZhipinCandidateRefTarget[] {
  const targets = candidates.map((candidate, position) => ({
    ...candidate,
    candidateRef: buildZhipinCandidateRef(position),
  }));
  latestCandidateRefTargetsByScope.set(
    getCurrentSemanticRefScope(),
    new Map(targets.map((target) => [target.candidateRef, target])),
  );
  return targets;
}

export function rememberZhipinRecommendJobRefs(
  jobs: readonly ZhipinRecommendJobRefSource[],
): ZhipinRecommendJobRefTarget[] {
  const targets = jobs.map((job, position) => ({
    ...job,
    jobRef: buildZhipinRecommendJobRef(position),
  }));
  latestRecommendJobRefTargetsByScope.set(
    getCurrentSemanticRefScope(),
    new Map(targets.map((target) => [target.jobRef, target])),
  );
  return targets;
}

export function clearZhipinCandidateRefsForTests(): void {
  latestCandidateRefTargetsByScope = new WeakMap();
}

export function clearZhipinRecommendJobRefsForTests(): void {
  latestRecommendJobRefTargetsByScope = new WeakMap();
}

export function resolveZhipinCandidateRefTarget(candidateRef: string): ZhipinCandidateRefTarget {
  const index = parseZhipinCandidateRef(candidateRef);
  if (index === undefined) {
    throw new Error(`candidateRef "${candidateRef}" 格式无效，应类似 @c1`);
  }

  const normalizedRef = buildZhipinCandidateRef(index);
  const target = latestCandidateRefTargetsByScope
    .get(getCurrentSemanticRefScope())
    ?.get(normalizedRef);
  if (!target || (!target.candidateId.trim() && !target.name?.trim())) {
    throw new Error(`候选人引用 ${normalizedRef} 已过期，请先调用 zhipin_get_candidate_list`);
  }
  return target;
}

export function resolveZhipinRecommendJobRefTarget(jobRef: string): ZhipinRecommendJobRefTarget {
  const index = parseZhipinRecommendJobRef(jobRef);
  if (index === undefined) {
    throw new Error(`jobRef "${jobRef}" 格式无效，应类似 @j1`);
  }

  const normalizedRef = buildZhipinRecommendJobRef(index);
  const target = latestRecommendJobRefTargetsByScope
    .get(getCurrentSemanticRefScope())
    ?.get(normalizedRef);
  if (!target || (!target.value.trim() && !target.label.trim())) {
    throw new Error(`岗位引用 ${normalizedRef} 已过期，请先调用 zhipin_list_recommend_jobs`);
  }

  return target;
}

export function resolveZhipinCandidateTargets(input: {
  readonly indices?: readonly number[] | undefined;
  readonly candidateRefs?: readonly string[] | undefined;
}): ZhipinCandidateRefTarget[] {
  // Virtual lists can reuse one DOM position for multiple distinct identities.
  // Resolve refs first so a bare index can never discard an identity check.
  const targets = new Map<string, ZhipinCandidateRefTarget>();
  const referencedIndices = new Set<number>();
  for (const candidateRef of input.candidateRefs ?? []) {
    const target = resolveZhipinCandidateRefTarget(candidateRef);
    targets.set(target.candidateRef, target);
    referencedIndices.add(target.index);
  }
  for (const index of new Set(input.indices)) {
    if (referencedIndices.has(index)) continue;
    const candidateRef = buildZhipinCandidateRef(index);
    if (targets.has(candidateRef)) {
      throw new Error(
        `索引 ${index} 与候选人引用 ${candidateRef} 冲突，请重新获取列表并只传 candidateRefs`,
      );
    }
    targets.set(candidateRef, { index, candidateRef, candidateId: "" });
  }
  if (targets.size === 0) {
    throw new Error("必须提供 indices 或 candidateRefs");
  }
  return [...targets.values()];
}

export function isZhipinCandidateTargetCurrent(
  target: ZhipinCandidateRefTarget,
  current: {
    readonly found?: boolean;
    readonly candidateId: string;
    readonly name?: string;
  },
): boolean {
  if (current.found === false) {
    return false;
  }

  if (target.candidateId.trim()) {
    return target.candidateId === current.candidateId;
  }

  if (target.name?.trim()) {
    return normalizeCandidateName(target.name) === normalizeCandidateName(current.name ?? "");
  }

  return true;
}

function normalizeCandidateName(name: string): string {
  return name.trim().toLocaleLowerCase("zh-CN");
}

function getCurrentSemanticRefScope(): object {
  return (
    getActiveDesktopBrowserRequest()?.contextManager ??
    getBrowserInstancePoolOrUndefined()?.getBundle().contextManager ??
    LEGACY_SEMANTIC_REF_SCOPE
  );
}
