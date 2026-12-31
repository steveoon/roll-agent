#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  formatUnsupportedNodeMessage,
  isSupportedNodeVersion,
  resolveCommandName,
  shouldEnableSqliteForCommand,
  shouldUseRuntimeServeBundle,
} from "./roll-bootstrap.mjs";

if (!isSupportedNodeVersion(process.versions.node)) {
  process.stderr.write(`${formatUnsupportedNodeMessage(process.versions.node)}\n`);
  process.exit(1);
}

const perfTraceEnabled = process.env.ROLL_PERF_TRACE === "1";
function emitBinPerf(phase, durationMs, meta) {
  if (!perfTraceEnabled) return;
  try {
    const record = {
      type: "roll.perf",
      phase,
      atMs: Math.round(performance.now() * 100) / 100,
      pid: process.pid,
      ...(durationMs === undefined ? {} : { durationMs: Math.round(durationMs * 100) / 100 }),
      ...(meta === undefined ? {} : { meta }),
    };
    process.stderr.write(`${JSON.stringify(record)}\n`);
  } catch {
    // Diagnostic trace must never disrupt CLI startup.
  }
}
emitBinPerf("bin.entry", undefined, { respawned: process.env.ROLL_SQLITE_RESPAWNED === "1" });

const binDir = dirname(fileURLToPath(import.meta.url));
const runtimeServeBundlePath = resolve(binDir, "../dist/runtime-serve/entry.mjs");

async function sqliteAvailable() {
  try {
    await import("node:sqlite");
    return true;
  } catch {
    return false;
  }
}

function sourceTreeAvailable() {
  return existsSync(resolve(binDir, "../src/cli/index.ts"));
}

function hasExecFlag(flag) {
  return process.execArgv.includes(flag);
}

function hasWarningSuppression() {
  return (
    process.execArgv.includes("--no-warnings") ||
    process.execArgv.includes("--disable-warning=ExperimentalWarning")
  );
}

const alreadyRespawned = process.env.ROLL_SQLITE_RESPAWNED === "1";
delete process.env.ROLL_SQLITE_RESPAWNED;

const cliArgs = process.argv.slice(2);
const commandName = resolveCommandName(cliArgs);
const useRuntimeServeBundle =
  shouldUseRuntimeServeBundle(cliArgs, process.env) && existsSync(runtimeServeBundlePath);
const shouldEnableSqlite = shouldEnableSqliteForCommand(commandName);
const hasSqliteFlag = hasExecFlag("--experimental-sqlite");
const needsSqliteFlag = shouldEnableSqlite && !hasSqliteFlag && !(await sqliteAvailable());
const needsTypeStripFlag =
  !useRuntimeServeBundle && sourceTreeAvailable() && !hasExecFlag("--experimental-strip-types");
const needsExperimentalWarningSuppression =
  shouldEnableSqlite && (needsSqliteFlag || hasSqliteFlag) && !hasWarningSuppression();

if (!alreadyRespawned && (needsSqliteFlag || needsTypeStripFlag)) {
  const nodeFlags = [
    ...(needsExperimentalWarningSuppression ? ["--disable-warning=ExperimentalWarning"] : []),
    ...(needsSqliteFlag ? ["--experimental-sqlite"] : []),
    ...(needsTypeStripFlag ? ["--experimental-strip-types"] : []),
  ];
  const result = spawnSync(process.execPath, [...nodeFlags, process.argv[1], ...cliArgs], {
    stdio: "inherit",
    env: { ...process.env, ROLL_SQLITE_RESPAWNED: "1" },
  });
  if (result.signal) {
    process.kill(process.pid, result.signal);
  }
  process.exit(result.status ?? 1);
}

const cliImportStart = perfTraceEnabled ? performance.now() : 0;
if (useRuntimeServeBundle) {
  const { runRuntimeServeEntry } = await import(pathToFileURL(runtimeServeBundlePath).href);
  if (perfTraceEnabled) {
    emitBinPerf("bin.cliImport", performance.now() - cliImportStart, {
      command: "runtime-serve",
      bundled: true,
    });
  }
  await runRuntimeServeEntry(cliArgs);
} else {
  await import("../dist/cli/index.js");
  if (perfTraceEnabled) {
    emitBinPerf("bin.cliImport", performance.now() - cliImportStart, {
      command: commandName ?? "",
    });
  }
}
