#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const coreRoot = resolve(import.meta.dirname, "..");
const sourceRoot = join(coreRoot, "native/win32");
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

const ADDON = "process-identity.node";
const SERVER = "Roll Server.exe";

// Zig places the PE32+ resource directory (data directory #2) at the start of .rsrc.
function serverResources(bytes, peOffset, filePath) {
  const header = peOffset + 24;
  const rva = bytes.readUInt32LE(header + 128);
  const size = bytes.readUInt32LE(header + 132);
  const sections = header + bytes.readUInt16LE(peOffset + 20);
  const count = bytes.readUInt16LE(peOffset + 6);
  for (let i = 0; i < count; i++) {
    const section = sections + i * 40;
    if (bytes.readUInt32LE(section + 12) !== rva) continue;
    const offset = bytes.readUInt32LE(section + 20);
    if (size > bytes.readUInt32LE(section + 16) || offset + size > bytes.length) break;
    return bytes.subarray(offset, offset + size);
  }
  throw new Error(`Missing or invalid PE resource directory in ${filePath}`);
}

async function verifyPe(filePath, expectedMachine, name) {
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
  if (name === SERVER) {
    // The PE32+ optional header starts after the signature and 20-byte COFF header.
    const header = peOffset + 24;
    if (bytes.readUInt16LE(header) !== 0x20b || bytes.readUInt16LE(header + 68) !== 2) {
      throw new Error(`Expected Windows GUI subsystem in ${filePath}`);
    }
    const resources = serverResources(bytes, peOffset, filePath);
    // VERSIONINFO values follow a UTF-16 key and optional DWORD alignment padding.
    const version = resources.toString("utf16le").replaceAll("\0\0", "\0");
    const fileVersion = version.split("FileVersion\0")[1]?.split("\0")[0];
    if (
      !version.includes("VS_VERSION_INFO") ||
      !version.includes("FileDescription\0Roll Server\0") ||
      !version.includes("ProductName\0Roll Server\0") ||
      !fileVersion ||
      !version.includes(`ProductVersion\0${fileVersion}\0`)
    ) {
      throw new Error(`Missing Roll Server VERSIONINFO in ${filePath}`);
    }
    if (!resources.includes('<requestedExecutionLevel level="asInvoker" uiAccess="false"/>')) {
      throw new Error(`Missing asInvoker manifest in ${filePath}`);
    }
    return;
  }
  const ascii = bytes.toString("latin1");
  for (const symbol of ["napi_register_module_v1", "node_api_module_get_api_version_v1"]) {
    if (!ascii.includes(symbol)) {
      throw new Error(`Missing expected N-API export symbol ${symbol} in ${filePath}`);
    }
  }
}

async function compileWithZig(target, name, outputPath, cacheRoot) {
  await mkdir(dirname(outputPath), { recursive: true });
  const result = spawnSync(
    "zig",
    [
      "cc",
      "-target",
      target.zigTarget,
      "-Os",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-Wno-unused-command-line-argument",
      "-Wl,-s",
      ...(name === SERVER
        ? [
            "-municode",
            "-Wl,--subsystem,windows",
            join(sourceRoot, "roll-server.c"),
            join(sourceRoot, "roll-server.rc"),
            "-lshell32",
          ]
        : [
            "-shared",
            "-fno-builtin",
            "-ffunction-sections",
            "-fdata-sections",
            "-nostartfiles",
            "-nodefaultlibs",
            "-Wl,--gc-sections",
            "-Wl,--entry,_DllMainCRTStartup",
            join(sourceRoot, "process-identity.c"),
            "-lkernel32",
          ]),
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
  await verifyPe(outputPath, target.peMachine, name);
}

async function main() {
  const rebuildPrebuilt = process.argv.includes("--rebuild-prebuilt");

  const cacheRoot = await mkdtemp(join(tmpdir(), "roll-win32-native-"));
  try {
    for (const target of TARGETS) {
      await rm(join(distNativeRoot, target.dirName), { recursive: true, force: true });
      for (const name of [ADDON, SERVER]) {
        const src = join(prebuiltRoot, target.dirName, name);
        const dst = join(distNativeRoot, target.dirName, name);
        if (!rebuildPrebuilt && existsSync(src)) {
          await verifyPe(src, target.peMachine, name);
          await mkdir(dirname(dst), { recursive: true });
          await copyFile(src, dst);
          continue;
        }
        if (!hasCommand("zig", ["version"])) {
          throw new Error(`Missing ${src} or rebuilding prebuilt binaries requires Zig`);
        }
        await compileWithZig(target, name, dst, cacheRoot);
        if (rebuildPrebuilt) {
          await mkdir(dirname(src), { recursive: true });
          await copyFile(dst, src);
        }
      }
    }
    console.log("  Prepared Win32 process-identity and Roll Server (x64, arm64)");
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
}

const entryPointUrl =
  process.argv[1] !== undefined ? pathToFileURL(resolve(process.argv[1])).href : undefined;

if (import.meta.url === entryPointUrl) {
  main().catch((error) => {
    console.error("build-win32-native.mjs failed:", error);
    process.exit(1);
  });
}
