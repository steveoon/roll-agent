#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const coreRoot = resolve(import.meta.dirname, "..");
const sourceFile = join(coreRoot, "native/win32/process-identity.c");
const prebuiltRoot = join(coreRoot, "native/prebuilt");
const distNativeRoot = join(coreRoot, "dist/native");

const TARGETS = [
  {
    arch: "x64",
    dirName: "win32-x64",
    zigTarget: "x86_64-windows-gnu",
    peMachine: 0x8664,
  },
  {
    arch: "arm64",
    dirName: "win32-arm64",
    zigTarget: "aarch64-windows-gnu",
    peMachine: 0xaa64,
  },
];

function hasCommand(command, args = ["--version"]) {
  const result = spawnSync(command, args, { stdio: "ignore", shell: false });
  return result.error === undefined && result.status === 0;
}

/** Validate PE/COFF header machine type and ensure the expected N-API export names exist. */
export async function verifyPeAddon(filePath, expectedMachine) {
  const bytes = await readFile(filePath);
  if (bytes.length < 256 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
    throw new Error(`Invalid MZ header in ${filePath}`);
  }
  const peOffset = bytes.readUInt32LE(0x3c);
  if (
    peOffset + 6 > bytes.length ||
    bytes[peOffset] !== 0x50 ||
    bytes[peOffset + 1] !== 0x45 ||
    bytes[peOffset + 2] !== 0x00 ||
    bytes[peOffset + 3] !== 0x00
  ) {
    throw new Error(`Invalid PE signature in ${filePath}`);
  }
  const machine = bytes.readUInt16LE(peOffset + 4);
  if (machine !== expectedMachine) {
    throw new Error(
      `Unexpected PE machine 0x${machine.toString(16)} in ${filePath} (expected 0x${expectedMachine.toString(16)})`,
    );
  }
  const ascii = bytes.toString("latin1");
  for (const symbol of ["napi_register_module_v1", "node_api_module_get_api_version_v1"]) {
    if (!ascii.includes(symbol)) {
      throw new Error(`Missing expected N-API export symbol ${symbol} in ${filePath}`);
    }
  }
}

async function compileWithZig(target, outputPath, cacheRoot) {
  await mkdir(dirname(outputPath), { recursive: true });
  const result = spawnSync(
    "zig",
    [
      "cc",
      "-target",
      target.zigTarget,
      "-shared",
      "-Os",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-Wno-unused-command-line-argument",
      "-fno-builtin",
      "-ffunction-sections",
      "-fdata-sections",
      "-nostartfiles",
      "-nodefaultlibs",
      "-Wl,--gc-sections",
      "-Wl,--entry,_DllMainCRTStartup",
      "-Wl,-s",
      sourceFile,
      "-lkernel32",
      "-o",
      outputPath,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ZIG_GLOBAL_CACHE_DIR: join(cacheRoot, "global"),
        ZIG_LOCAL_CACHE_DIR: join(cacheRoot, "local"),
      },
      shell: false,
    },
  );
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(
      `zig cc failed for ${target.dirName}: ${result.error?.message ?? result.stderr ?? `exit ${String(result.status)}`}`,
    );
  }
  await verifyPeAddon(outputPath, target.peMachine);
}

async function main() {
  const rebuildPrebuilt = process.argv.includes("--rebuild-prebuilt");
  await rm(distNativeRoot, { recursive: true, force: true });

  const allPrebuiltPresent = TARGETS.every((target) =>
    existsSync(join(prebuiltRoot, target.dirName, "process-identity.node")),
  );

  if (!rebuildPrebuilt && allPrebuiltPresent) {
    for (const target of TARGETS) {
      const src = join(prebuiltRoot, target.dirName, "process-identity.node");
      const dst = join(distNativeRoot, target.dirName, "process-identity.node");
      await verifyPeAddon(src, target.peMachine);
      await mkdir(dirname(dst), { recursive: true });
      await copyFile(src, dst);
    }
    console.log(
      `  Copied prebuilt Win32 process-identity addons (${TARGETS.map((t) => t.dirName).join(", ")})`,
    );
    return;
  }

  if (!hasCommand("zig", ["version"])) {
    if (rebuildPrebuilt) {
      throw new Error("zig is required to rebuild Win32 process-identity prebuilt addons");
    }
    console.log(
      "  Skipped Win32 process-identity addon build (no prebuilt binary or zig compiler)",
    );
    return;
  }

  const cacheRoot = await mkdtemp(join(tmpdir(), "roll-win32-identity-zig-"));
  try {
    for (const target of TARGETS) {
      const distPath = join(distNativeRoot, target.dirName, "process-identity.node");
      await compileWithZig(target, distPath, cacheRoot);
      if (rebuildPrebuilt) {
        const prebuiltPath = join(prebuiltRoot, target.dirName, "process-identity.node");
        await mkdir(dirname(prebuiltPath), { recursive: true });
        await copyFile(distPath, prebuiltPath);
      }
    }
    console.log(
      `  Compiled Win32 process-identity addons (${TARGETS.map((t) => t.dirName).join(", ")})`,
    );
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
}

const entryPointUrl =
  process.argv[1] !== undefined ? pathToFileURL(resolve(process.argv[1])).href : undefined;

if (import.meta.url === entryPointUrl) {
  main().catch((error) => {
    console.error("build-win32-process-identity.mjs failed:", error);
    process.exit(1);
  });
}
