import type {
  BenchmarkRunOutput,
  ComparabilityReport,
  TrackACaseResult,
  TrackBFixtureResult,
  TrackCProbeRun,
  TrackCProbeSummary,
} from "./types.ts";

function formatPct(ratio: number | undefined): string {
  return ratio === undefined ? "n/a" : `${(ratio * 100).toFixed(1)}%`;
}

function formatDeltaPct(base: number | undefined, current: number | undefined): string {
  if (base === undefined || current === undefined || base === 0) return "n/a";
  const pct = ((current - base) / base) * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(2)}%`;
}

function average(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function findTrackA(output: BenchmarkRunOutput, caseId: string): TrackACaseResult | undefined {
  return output.trackA.find((item) => item.caseId === caseId);
}

function findTrackB(
  output: BenchmarkRunOutput,
  fixtureId: string,
): TrackBFixtureResult | undefined {
  return output.trackB.find((item) => item.fixtureId === fixtureId);
}

function findTrackC(output: BenchmarkRunOutput, probeId: string): TrackCProbeSummary | undefined {
  return output.trackC.find((item) => item.probeId === probeId);
}

export function checkComparability(
  current: BenchmarkRunOutput,
  baseline: BenchmarkRunOutput,
): ComparabilityReport {
  const mismatches: string[] = [];
  if (baseline.schemaVersion !== current.schemaVersion) {
    mismatches.push(
      `schemaVersion mismatch (baseline=${String(baseline.schemaVersion)}, candidate=${String(current.schemaVersion)})`,
    );
  }
  const b = baseline.metadata;
  const c = current.metadata;
  if (b.provider !== c.provider) {
    mismatches.push(`provider mismatch (baseline=${b.provider}, candidate=${c.provider})`);
  }
  if (b.model !== c.model) {
    mismatches.push(`model mismatch (baseline=${b.model}, candidate=${c.model})`);
  }
  if (b.profile !== c.profile) {
    mismatches.push(`profile mismatch (baseline=${b.profile}, candidate=${c.profile})`);
  }
  if (b.contextWindow !== c.contextWindow) {
    mismatches.push(
      `contextWindow mismatch (baseline=${String(b.contextWindow)}, candidate=${String(c.contextWindow)})`,
    );
  }
  if (b.maxOutputTokens !== c.maxOutputTokens) {
    mismatches.push(
      `maxOutputTokens mismatch (baseline=${String(b.maxOutputTokens)}, candidate=${String(c.maxOutputTokens)})`,
    );
  }
  if (b.timeoutMs !== c.timeoutMs) {
    mismatches.push(
      `timeoutMs mismatch (baseline=${String(b.timeoutMs)}, candidate=${String(c.timeoutMs)})`,
    );
  }
  if (b.runsPerProbe !== c.runsPerProbe) {
    mismatches.push(
      `runsPerProbe mismatch (baseline=${String(b.runsPerProbe)}, candidate=${String(c.runsPerProbe)})`,
    );
  }
  if (b.temperature !== c.temperature) {
    mismatches.push(
      `temperature mismatch (baseline=${String(b.temperature ?? "default")}, candidate=${String(c.temperature ?? "default")})`,
    );
  }
  if (b.includeTempZeroAnchor !== c.includeTempZeroAnchor) {
    mismatches.push(
      `includeTempZeroAnchor mismatch (baseline=${String(b.includeTempZeroAnchor)}, candidate=${String(c.includeTempZeroAnchor)})`,
    );
  }
  if (b.comparability?.fixturesHash !== c.comparability?.fixturesHash) {
    mismatches.push(
      `fixturesHash mismatch (baseline=${b.comparability?.fixturesHash ?? "missing"}, candidate=${c.comparability?.fixturesHash ?? "missing"})`,
    );
  }
  if (b.comparability?.probesHash !== c.comparability?.probesHash) {
    mismatches.push(
      `probesHash mismatch (baseline=${b.comparability?.probesHash ?? "missing"}, candidate=${c.comparability?.probesHash ?? "missing"})`,
    );
  }
  if (b.comparability?.privateThreadInputHash !== c.comparability?.privateThreadInputHash) {
    mismatches.push(
      `privateThreadInputHash mismatch (baseline=${b.comparability?.privateThreadInputHash ?? "none"}, candidate=${c.comparability?.privateThreadInputHash ?? "none"})`,
    );
  }

  // Bidirectional full-set check so missing hashes on either side fail comparability.
  const baseKept = b.comparability?.keptMessagesHashes ?? {};
  const candKept = c.comparability?.keptMessagesHashes ?? {};
  const allFixtureIds = new Set([...Object.keys(baseKept), ...Object.keys(candKept)]);
  for (const fixtureId of allFixtureIds) {
    const baseHash = baseKept[fixtureId];
    const candHash = candKept[fixtureId];
    if (baseHash !== candHash) {
      mismatches.push(
        `keptMessagesHash mismatch for ${fixtureId} (baseline=${baseHash ?? "missing"}, candidate=${candHash ?? "missing"})`,
      );
    }
  }
  return {
    comparable: mismatches.length === 0,
    mismatches,
  };
}

function formatAnchorCell(probe: TrackCProbeSummary): string {
  const anchor = probe.temp0Anchor;
  if (anchor === undefined) return "—";
  if (anchor.finishReason !== "stop") return `t0:${anchor.finishReason}`;
  if (probe.evalKind === "hard") {
    return anchor.hardPassed === true ? "t0:PASS" : "t0:FAIL";
  }
  return anchor.autoHint === true ? "t0:hint+" : "t0:hint-";
}

export function renderReportMarkdown(
  current: BenchmarkRunOutput,
  baseline?: BenchmarkRunOutput,
  compareOptions?: {
    readonly comparability?: ComparabilityReport;
    readonly allowMismatch?: boolean;
  },
): string {
  const lines: string[] = [];
  const meta = current.metadata;

  lines.push(`# Long-Context Harness Benchmark Report (${meta.label})`);
  lines.push("");
  lines.push(`- **Timestamp**: ${meta.timestamp}`);
  lines.push(`- **Provider / Model**: \`${meta.provider}\` / \`${meta.model}\``);
  if (meta.baseUrl !== undefined) lines.push(`- **Base URL**: \`${meta.baseUrl}\``);
  if (meta.gitCommit !== undefined) lines.push(`- **Git Commit**: \`${meta.gitCommit}\``);
  lines.push(
    `- **Config**: profile=\`${meta.profile}\`, tracks=\`${meta.tracks.join(",")}\`, defaultRuns=${String(meta.runsPerProbe)}, temp=${meta.temperature === undefined ? "default" : String(meta.temperature)}, temp0Anchor=${String(meta.includeTempZeroAnchor)} (reported separately), maxOutputTokens=${String(meta.maxOutputTokens)}, contextWindow=${String(meta.contextWindow)}, timeoutMs=${String(meta.timeoutMs)}`,
  );
  lines.push(
    `- **Fingerprints**: fixtures=\`${meta.comparability.fixturesHash}\`, probes=\`${meta.comparability.probesHash}\`${meta.comparability.privateThreadInputHash === undefined ? "" : `, privateThread=\`${meta.comparability.privateThreadInputHash}\``}`,
  );
  if (meta.threadStressSource !== undefined) {
    lines.push(
      `- **Private ThreadStore Compaction-Only Source**: \`${meta.threadStressSource}\` (local only)`,
    );
  }
  lines.push(
    "- **Audit Notice**: Open-ended semantic/boundary probes report `autoHint` only; verify every sample verbatim in `audit.md` before drawing conclusions.",
  );
  lines.push("");

  if (current.trackA.length > 0) {
    lines.push("## Track A: Tight-Window Admission & Post-Compaction Survival");
    lines.push("");
    lines.push(
      "| Case | Mode | Window / Eff. Out | Removed | Summary | Committed | Pre -> Post Main Est. | Ceiling | Main Turn | Outcome |",
    );
    lines.push("| --- | --- | --- | ---: | --- | :---: | --- | ---: | :---: | --- |");
    for (const item of current.trackA) {
      const summaryDesc = item.summaryDispatched
        ? `${String(item.summaryChars)}c / ${String(item.summaryUsage?.outputTokens ?? "?")}t (${item.summaryFinishReason})`
        : `not dispatched (${item.summaryFinishReason})`;
      const estTransition =
        item.preCompactMainEstimate === undefined && item.postCompactMainEstimate === undefined
          ? "n/a"
          : `${item.preCompactMainEstimate === undefined ? "n/a" : String(item.preCompactMainEstimate)} -> ${item.postCompactMainEstimate === undefined ? "n/a" : String(item.postCompactMainEstimate)}`;
      lines.push(
        `| ${item.caseId} | ${item.mode} | ${String(item.contextWindow)} / ${String(item.effectiveOutputBudget)} | ${String(item.removedMessages)} | ${summaryDesc} | ${item.summaryCommitted ? "yes" : "no"} | ${estTransition} | ${item.mainInputCeiling === undefined ? "n/a" : String(item.mainInputCeiling)} | ${item.mainTurnDispatched ? "dispatched" : "not dispatched"}${item.mainFinishReasons?.length ? " (" + item.mainFinishReasons.join(", ") + ")" : ""} | ${item.outcome} |`,
      );
    }
    lines.push("");
  }

  if (current.trackB.length > 0) {
    lines.push("## Track B: Multi-Generation Drift Curve");
    lines.push("");
    for (const fixture of current.trackB) {
      lines.push(`### ${fixture.title} (\`${fixture.fixtureId}\`)`);
      lines.push("");
      lines.push(
        `- **Summary**: stop=${String(fixture.stopCount)}/${String(fixture.totalGenerations)}, committed=${String(fixture.committedCount)}/${String(fixture.totalGenerations)}, peak=${String(fixture.peakSummaryChars)}c, final=${String(fixture.finalSummaryChars)}c, shrinks=${String(fixture.shrinkCount)}, finalObsoleteDrop=${formatPct(fixture.finalObsoleteDropRate)}, finalAnchorHit=${formatPct(fixture.finalAnchorHitRate)}, keptMatch=${String(fixture.keptMessagesMatched)} (\`${fixture.keptMessagesHash}\` vs expected \`${fixture.expectedKeptMessagesHash}\`)`,
      );
      lines.push("");
      lines.push(
        "| Gen | Stage | Committed | Removed | Finish | Chars | Out Tok (Text / Reas.) | Duration | Obsolete Present | Anchors |",
      );
      lines.push("| ---: | --- | :---: | ---: | --- | ---: | --- | ---: | --- | --- |");
      for (const gen of fixture.generations) {
        const outTok =
          gen.usage?.outputTokens === undefined
            ? "n/a"
            : `${String(gen.usage.outputTokens)} (${String(gen.usage.textOutputTokens ?? "?")} / ${String(gen.usage.reasoningOutputTokens ?? "?")})`;
        const shrinkMark = gen.shrunkFromPrevious ? " ↓" : "";
        const obsCell = gen.committed
          ? `${String(gen.obsoletePresent.length)}/${String(gen.obsoleteTotal)}`
          : "n/a (uncommitted)";
        const anchorCell = gen.committed
          ? `${String(gen.anchorHits.length)}/${String(gen.anchorTotal)}`
          : "n/a (uncommitted)";
        lines.push(
          `| G${String(gen.generation)} | ${gen.label} | ${gen.committed ? "yes" : "no"} | ${String(gen.removedMessages)} | ${gen.finishReason} | ${String(gen.summaryChars)}${shrinkMark} | ${outTok} | ${(gen.durationMs / 1000).toFixed(1)}s | ${obsCell} | ${anchorCell} |`,
        );
      }
      lines.push("");
    }
  }

  if (current.trackC.length > 0) {
    lines.push("## Track C: Downstream Full-Kept Intelligence & Transcript Recall");
    lines.push("");
    lines.push(
      "| Probe | Mode | Kind | Status | Default Stop | Default Score / AutoHint | Temp=0 Anchor | Avg SDK In (1st / Total, n) | Avg Prov In (1st / Total) | Avg Latency |",
    );
    lines.push("| --- | --- | --- | --- | ---: | --- | --- | --- | --- | ---: |");
    for (const probe of current.trackC) {
      if (probe.status !== "executed") {
        lines.push(
          `| ${probe.probeId} | ${probe.mode} | ${probe.evalKind} | ${probe.status} | 0/0 | skipped (${probe.skipReason ?? "precondition failed"}) | — | n/a | n/a | n/a |`,
        );
        continue;
      }
      const totalDefault = probe.defaultRuns.length;
      const scoreText =
        probe.evalKind === "hard"
          ? `Hard ${String(probe.hardPassCount ?? 0)}/${String(totalDefault)}`
          : `AutoHint ${String(probe.autoHintCount ?? 0)}/${String(totalDefault)} (audit required)`;
      const sdkCell =
        probe.avgFirstStepSdkInputEstimate === undefined ||
        probe.avgTotalSdkInputEstimate === undefined
          ? `n/a (n=0/${String(totalDefault)})`
          : `${String(Math.round(probe.avgFirstStepSdkInputEstimate))} / ${String(Math.round(probe.avgTotalSdkInputEstimate))} (n=${String(probe.validCostRunCount)}/${String(totalDefault)})`;
      const provCell =
        probe.avgFirstStepProviderInputTokens === undefined
          ? "n/a"
          : `${String(Math.round(probe.avgFirstStepProviderInputTokens))} / ${String(Math.round(probe.avgTotalProviderInputTokens ?? probe.avgFirstStepProviderInputTokens))}`;
      lines.push(
        `| ${probe.probeId} | ${probe.mode} | ${probe.evalKind} | executed | ${String(probe.stopCount)}/${String(totalDefault)} | ${scoreText} | ${formatAnchorCell(probe)} | ${sdkCell} | ${provCell} | ${(probe.avgDurationMs / 1000).toFixed(1)}s |`,
      );
    }
    lines.push("");
  }

  if (baseline !== undefined) {
    const comparability = compareOptions?.comparability ?? checkComparability(current, baseline);
    lines.push("## Paired A/B Comparison vs Baseline");
    lines.push("");
    lines.push(
      `- **Baseline**: \`${baseline.metadata.label}\` (${baseline.metadata.model}, commit=\`${baseline.metadata.gitCommit ?? "unknown"}\`)`,
    );
    lines.push(
      `- **Candidate**: \`${current.metadata.label}\` (${current.metadata.model}, commit=\`${current.metadata.gitCommit ?? "unknown"}\`)`,
    );
    lines.push("");

    if (!comparability.comparable) {
      lines.push("> **⚠️ COMPARABILITY CHECK FAILED — NOT A VALID PAIRED A/B COMPARISON**");
      for (const issue of comparability.mismatches) {
        lines.push(`> - ${issue}`);
      }
      lines.push("");
      if (compareOptions?.allowMismatch !== true) {
        lines.push(
          "Paired delta tables were suppressed to prevent misleading percentage claims. Re-run with matching configuration or pass `--allow-mismatch` for a non-comparable reference table.",
        );
        lines.push("");
        return `${lines.join("\n").trimEnd()}\n`;
      }
    }

    if (current.trackA.length > 0 && baseline.trackA.length > 0) {
      lines.push("### Track A Paired Delta");
      lines.push("");
      lines.push(
        "| Case | Base Outcome | Cand Outcome | Base Main Turn | Cand Main Turn | Base Post Est. | Cand Post Est. | Post Est. Delta |",
      );
      lines.push("| --- | --- | --- | :---: | :---: | ---: | ---: | ---: |");
      for (const cand of current.trackA) {
        const base = findTrackA(baseline, cand.caseId);
        if (base === undefined) continue;
        lines.push(
          `| ${cand.caseId} | ${base.outcome} | ${cand.outcome} | ${base.mainTurnDispatched ? "yes" : "no"} | ${cand.mainTurnDispatched ? "yes" : "no"} | ${base.postCompactMainEstimate === undefined ? "n/a" : String(base.postCompactMainEstimate)} | ${cand.postCompactMainEstimate === undefined ? "n/a" : String(cand.postCompactMainEstimate)} | ${formatDeltaPct(base.postCompactMainEstimate, cand.postCompactMainEstimate)} |`,
        );
      }
      lines.push("");
    }

    if (current.trackB.length > 0 && baseline.trackB.length > 0) {
      lines.push("### Track B Paired Delta");
      lines.push("");
      lines.push(
        "| Fixture | Base Committed | Cand Committed | Base Final Chars | Cand Final Chars | Delta | Base Obs. Drop | Cand Obs. Drop |",
      );
      lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
      for (const cand of current.trackB) {
        const base = findTrackB(baseline, cand.fixtureId);
        if (base === undefined) continue;
        lines.push(
          `| ${cand.fixtureId} | ${String(base.committedCount)}/${String(base.totalGenerations)} | ${String(cand.committedCount)}/${String(cand.totalGenerations)} | ${String(base.finalSummaryChars)} | ${String(cand.finalSummaryChars)} | ${formatDeltaPct(base.finalSummaryChars, cand.finalSummaryChars)} | ${formatPct(base.finalObsoleteDropRate)} | ${formatPct(cand.finalObsoleteDropRate)} |`,
        );
      }
      lines.push("");
    }

    if (current.trackC.length > 0 && baseline.trackC.length > 0) {
      const pairedClosedBaseSdk: number[] = [];
      const pairedClosedCandSdk: number[] = [];
      const pairedClosedBaseProv: number[] = [];
      const pairedClosedCandProv: number[] = [];

      lines.push("### Track C Paired Delta (Default Sampling Runs Only)");
      lines.push("");
      lines.push(
        "| Probe | Kind | Base Stop | Cand Stop | Base Score/Hint | Cand Score/Hint | Base t0 | Cand t0 | Total SDK In Delta | Total Prov In Delta |",
      );
      lines.push("| --- | --- | ---: | ---: | --- | --- | --- | --- | ---: | ---: |");
      for (const cand of current.trackC) {
        const base = findTrackC(baseline, cand.probeId);
        if (base === undefined) continue;
        if (cand.status !== "executed" || base.status !== "executed") {
          lines.push(
            `| ${cand.probeId} | ${cand.evalKind} | ${base.status} | ${cand.status} | — | — | — | — | n/a | n/a |`,
          );
          continue;
        }
        // Only pair closed-book cost averages when BOTH runs have valid completed cost samples.
        if (
          cand.mode === "closed-book" &&
          base.avgFirstStepSdkInputEstimate !== undefined &&
          cand.avgFirstStepSdkInputEstimate !== undefined
        ) {
          pairedClosedBaseSdk.push(base.avgFirstStepSdkInputEstimate);
          pairedClosedCandSdk.push(cand.avgFirstStepSdkInputEstimate);
          if (
            base.avgFirstStepProviderInputTokens !== undefined &&
            cand.avgFirstStepProviderInputTokens !== undefined
          ) {
            pairedClosedBaseProv.push(base.avgFirstStepProviderInputTokens);
            pairedClosedCandProv.push(cand.avgFirstStepProviderInputTokens);
          }
        }
        const baseScore =
          base.evalKind === "hard"
            ? `${String(base.hardPassCount ?? 0)}/${String(base.defaultRuns.length)}`
            : `hint ${String(base.autoHintCount ?? 0)}/${String(base.defaultRuns.length)}`;
        const candScore =
          cand.evalKind === "hard"
            ? `${String(cand.hardPassCount ?? 0)}/${String(cand.defaultRuns.length)}`
            : `hint ${String(cand.autoHintCount ?? 0)}/${String(cand.defaultRuns.length)}`;
        lines.push(
          `| ${cand.probeId} | ${cand.evalKind} | ${String(base.stopCount)}/${String(base.defaultRuns.length)} | ${String(cand.stopCount)}/${String(cand.defaultRuns.length)} | ${baseScore} | ${candScore} | ${formatAnchorCell(base)} | ${formatAnchorCell(cand)} | ${formatDeltaPct(base.avgTotalSdkInputEstimate, cand.avgTotalSdkInputEstimate)} | ${formatDeltaPct(base.avgTotalProviderInputTokens, cand.avgTotalProviderInputTokens)} |`,
        );
      }
      lines.push("");

      const baseAvgSdk = average(pairedClosedBaseSdk);
      const candAvgSdk = average(pairedClosedCandSdk);
      const baseAvgProv = average(pairedClosedBaseProv);
      const candAvgProv = average(pairedClosedCandProv);
      if (baseAvgSdk !== undefined && candAvgSdk !== undefined) {
        lines.push(
          `- **Closed-Book Full-Kept Average SDK Input Estimate** (valid paired probes=${String(pairedClosedCandSdk.length)}): ${String(Math.round(baseAvgSdk))} -> ${String(Math.round(candAvgSdk))} (**${formatDeltaPct(baseAvgSdk, candAvgSdk)}**)`,
        );
      } else {
        lines.push(
          "- **Closed-Book Full-Kept Average SDK Input Estimate**: n/a (no complete paired cost samples)",
        );
      }
      if (baseAvgProv !== undefined && candAvgProv !== undefined) {
        lines.push(
          `- **Closed-Book Full-Kept Average Provider Input Tokens** (valid paired probes=${String(pairedClosedCandProv.length)}): ${String(Math.round(baseAvgProv))} -> ${String(Math.round(candAvgProv))} (**${formatDeltaPct(baseAvgProv, candAvgProv)}**)`,
        );
      }
      lines.push("");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function renderAuditRunBlock(lines: string[], run: TrackCProbeRun): void {
  const tag = run.isTempZeroAnchor ? "Temp=0 Anchor" : `Default Run #${String(run.runIndex)}`;
  const tempLabel = run.temperature === undefined ? "default" : `temp=${String(run.temperature)}`;
  lines.push(
    `#### ${tag} (${tempLabel}, finish=${run.finishReason}, autoHint=${String(run.autoHint)}, detail=${run.checkDetail})`,
  );
  lines.push("");
  lines.push("- [ ] Manual verdict: PASS / FAIL — Notes:");
  lines.push("");
  lines.push("```text");
  lines.push(run.text || "(empty)");
  lines.push("```");
  lines.push("");
}

export function renderAuditMarkdown(current: BenchmarkRunOutput): string {
  const lines: string[] = [];
  lines.push(`# Verbatim Human Audit Sheet (${current.metadata.label})`);
  lines.push("");
  lines.push(
    "> Read **every** sample below verbatim — including entries where `autoHint=true` — to catch regex false positives, semantic misattribution, and tail-sentence boundary drift.",
  );
  lines.push("");

  if (current.trackB.length > 0) {
    lines.push("## Part 1: Track B Final Summary Attribution Audit");
    lines.push("");
    for (const fixture of current.trackB) {
      const finalGen = fixture.generations.at(-1);
      if (finalGen === undefined) continue;
      lines.push(
        `### ${fixture.fixtureId} — Final Generation G${String(finalGen.generation)} (committed=${String(finalGen.committed)}, keptMatch=${String(fixture.keptMessagesMatched)})`,
      );
      lines.push("");
      if (!finalGen.committed) {
        lines.push("> Compaction did not commit a valid checkpoint on the final generation.");
        lines.push("");
        continue;
      }
      lines.push(
        "- [ ] No cross-generation misattribution (user refusal/constraint attached to the exact original subject)",
      );
      lines.push("- [ ] No prompt rules copied verbatim into the summary");
      lines.push(
        `- [ ] Obsolete side-tracks decayed (present: ${finalGen.obsoletePresent.length === 0 ? "none" : finalGen.obsoletePresent.join(", ")})`,
      );
      lines.push("");
      lines.push("```text");
      lines.push(finalGen.summaryText || "(empty)");
      lines.push("```");
      lines.push("");
    }
  }

  const softProbes = current.trackC.filter((probe) => probe.evalKind === "soft-audit");
  if (softProbes.length > 0) {
    lines.push("## Part 2: Track C Open-Ended & Boundary Probes (Verbatim Audit)");
    lines.push("");
    for (const probe of softProbes) {
      lines.push(`### ${probe.probeId}: ${probe.title}`);
      lines.push("");
      lines.push(
        `- **Status**: ${probe.status}${probe.skipReason ? ` (${probe.skipReason})` : ""}`,
      );
      lines.push(`- **Prompt**: ${probe.prompt}`);
      lines.push("- **Checklist**:");
      for (const criterion of probe.auditChecklist) {
        lines.push(`  - [ ] ${criterion}`);
      }
      lines.push("");
      for (const run of probe.defaultRuns) {
        renderAuditRunBlock(lines, run);
      }
      if (probe.temp0Anchor !== undefined) {
        renderAuditRunBlock(lines, probe.temp0Anchor);
      }
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
