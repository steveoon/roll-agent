import type { EvalProfile, MultiGenFixture, TightWindowFixture } from "../types.ts";
import { F1_DIAGNOSTIC_BOUNDARIES } from "./f1-diagnostic-boundaries.ts";
import { F2_BRANCH_MIGRATION } from "./f2-branch-migration.ts";
import { F3_TIGHT_WINDOW_NOISE } from "./f3-tight-window-noise.ts";
import { F4_LONG_HORIZON_STRESS } from "./f4-long-horizon-stress.ts";
import { PROGRESS_FIXTURES } from "./f5-progress.ts";

export {
  F1_DIAGNOSTIC_BOUNDARIES,
  F2_BRANCH_MIGRATION,
  F3_TIGHT_WINDOW_NOISE,
  F4_LONG_HORIZON_STRESS,
};

export const MULTI_GEN_FIXTURES: readonly MultiGenFixture[] = [
  F1_DIAGNOSTIC_BOUNDARIES,
  F2_BRANCH_MIGRATION,
  F4_LONG_HORIZON_STRESS,
];

export function selectMultiGenFixtures(profile: EvalProfile): readonly MultiGenFixture[] {
  if (profile === "progress") return PROGRESS_FIXTURES;
  return profile === "deep"
    ? MULTI_GEN_FIXTURES
    : MULTI_GEN_FIXTURES.filter((fixture) => fixture.profile === "standard");
}

export const TIGHT_WINDOW_FIXTURES: readonly TightWindowFixture[] = [F3_TIGHT_WINDOW_NOISE];
