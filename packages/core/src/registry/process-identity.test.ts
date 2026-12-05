import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import {
  isProcessStartToken,
  isWindowsNativeIdentityDisabled,
  PROCESS_START_TOKEN_VERIFICATION_REASONS,
  PROCESS_START_TOKEN_VERIFICATION_STATUSES,
  readProcessStartToken,
  identityCommandTimeoutMs,
  resolveTrustedWindowsNativeIdentityAddonPath,
  resolveTrustedWindowsPowerShellExecutables,
  verifyProcessStartToken,
  WINDOWS_NATIVE_IDENTITY_DISABLE_ENV,
} from "./process-identity.ts";
import type { ProcessStartToken } from "./process-identity.ts";

test("recognizes legacy and current process start token versions", () => {
  assert.equal(isProcessStartToken(`pst-v1:${"0".repeat(64)}`), true);
  assert.equal(isProcessStartToken(`pst-v2:${"a".repeat(64)}`), true);
  assert.equal(isProcessStartToken(`pst-v3:${"a".repeat(64)}`), false);
  assert.equal(isProcessStartToken(`pst-v2:${"A".repeat(64)}`), false);
  assert.equal(isProcessStartToken("pst-v2:not-a-digest"), false);
  assert.equal(isProcessStartToken(undefined), false);
});

test("writes pst-v2 tokens and rejects invalid PIDs", () => {
  assert.equal(readProcessStartToken(0), undefined);
  assert.equal(readProcessStartToken(-1), undefined);
  assert.equal(readProcessStartToken(1.5), undefined);
  assert.equal(readProcessStartToken(Number.MAX_SAFE_INTEGER + 1), undefined);

  const token = readProcessStartToken(process.pid);
  assert.ok(token);
  assert.match(token, /^pst-v2:[a-f0-9]{64}$/u);
});

test("verifies a matching process and proves a live-token mismatch", () => {
  const currentToken = readProcessStartToken(process.pid);
  assert.ok(currentToken);

  const unavailable = verifyProcessStartToken(0, currentToken);
  assert.deepEqual(unavailable, {
    status: PROCESS_START_TOKEN_VERIFICATION_STATUSES.UNAVAILABLE,
    reason: PROCESS_START_TOKEN_VERIFICATION_REASONS.INVALID_PID,
    currentProcessStartToken: undefined,
  });

  const match = verifyProcessStartToken(process.pid, currentToken);
  assert.deepEqual(match, {
    status: PROCESS_START_TOKEN_VERIFICATION_STATUSES.MATCH,
    reason: PROCESS_START_TOKEN_VERIFICATION_REASONS.TOKEN_MATCH,
    currentProcessStartToken: currentToken,
  });

  const differentToken = requireProcessStartToken(
    `pst-v2:${currentToken.endsWith("0".repeat(64)) ? "1".repeat(64) : "0".repeat(64)}`,
  );
  const mismatch = verifyProcessStartToken(process.pid, differentToken);
  assert.equal(mismatch.status, PROCESS_START_TOKEN_VERIFICATION_STATUSES.MISMATCH);
  assert.equal(mismatch.reason, PROCESS_START_TOKEN_VERIFICATION_REASONS.TOKEN_MISMATCH);
  assert.equal(mismatch.currentProcessStartToken, currentToken);
});

test("returns mismatch after the represented PID has exited", () => {
  const currentToken = readProcessStartToken(process.pid);
  assert.ok(currentToken);

  const child = spawnSync(process.execPath, ["-e", ""], {
    encoding: "utf-8",
    shell: false,
    windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.ok(child.pid > 0);

  const verification = verifyProcessStartToken(child.pid, currentToken);
  assert.equal(verification.status, PROCESS_START_TOKEN_VERIFICATION_STATUSES.MISMATCH);
  assert.ok(
    verification.reason === PROCESS_START_TOKEN_VERIFICATION_REASONS.PROCESS_NOT_FOUND ||
      verification.reason === PROCESS_START_TOKEN_VERIFICATION_REASONS.TOKEN_MISMATCH,
  );
});

test("pst-v2 identity is stable across caller time zones", () => {
  const originalTimeZone = process.env.TZ;
  try {
    process.env.TZ = "UTC";
    const utcToken = readProcessStartToken(process.pid);
    assert.ok(utcToken);

    process.env.TZ = "Pacific/Honolulu";
    const honoluluToken = readProcessStartToken(process.pid);
    assert.ok(honoluluToken);

    assert.equal(honoluluToken, utcToken);
  } finally {
    restoreTimeZone(originalTimeZone);
  }
});

test("verifies an exact legacy token for the current process", () => {
  const legacyToken = readLegacyProcessStartToken(process.pid);
  assert.ok(legacyToken);

  const verification = verifyProcessStartToken(process.pid, legacyToken);
  assert.equal(verification.status, PROCESS_START_TOKEN_VERIFICATION_STATUSES.MATCH);
  assert.equal(verification.reason, PROCESS_START_TOKEN_VERIFICATION_REASONS.TOKEN_MATCH);
  assert.equal(verification.currentProcessStartToken, legacyToken);
});

test(
  "treats a timezone-induced Darwin pst-v1 mismatch as unavailable",
  { skip: process.platform !== "darwin" },
  () => {
    const originalTimeZone = process.env.TZ;
    try {
      process.env.TZ = "UTC";
      const legacyToken = readLegacyProcessStartToken(process.pid);
      assert.ok(legacyToken);

      process.env.TZ = "Pacific/Honolulu";
      const verification = verifyProcessStartToken(process.pid, legacyToken);
      assert.equal(verification.status, PROCESS_START_TOKEN_VERIFICATION_STATUSES.UNAVAILABLE);
      assert.equal(
        verification.reason,
        PROCESS_START_TOKEN_VERIFICATION_REASONS.LEGACY_TOKEN_UNVERIFIABLE,
      );
    } finally {
      restoreTimeZone(originalTimeZone);
    }
  },
);

function requireProcessStartToken(value: string): ProcessStartToken {
  assert.ok(isProcessStartToken(value));
  return value;
}

function readLegacyProcessStartToken(pid: number): ProcessStartToken | undefined {
  const rawIdentity = readLegacyRawProcessStartIdentity(pid);
  if (rawIdentity === undefined) return undefined;

  const token = `pst-v1:${createHash("sha256").update(rawIdentity).digest("hex")}`;
  return isProcessStartToken(token) ? token : undefined;
}

function readLegacyRawProcessStartIdentity(pid: number): string | undefined {
  switch (process.platform) {
    case "linux":
    case "android":
      return readLegacyLinuxProcessStartIdentity(pid);
    case "darwin":
      return readLegacyDarwinProcessStartIdentity(pid);
    case "win32":
      return readLegacyWindowsProcessStartIdentity(pid);
    default:
      return readLegacyPosixProcessStartIdentity(pid);
  }
}

function readLegacyLinuxProcessStartIdentity(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf-8");
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0) return undefined;

    const fields = stat
      .slice(commandEnd + 1)
      .trim()
      .split(/\s+/u);
    const startTime = fields[19];
    if (startTime === undefined || !/^\d+$/u.test(startTime)) return undefined;

    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim();
    return bootId.length > 0 ? `linux:${bootId}:${startTime}` : undefined;
  } catch {
    return undefined;
  }
}

function readLegacyDarwinProcessStartIdentity(pid: number): string | undefined {
  const startedAt = runLegacyIdentityCommand("/bin/ps", ["-p", String(pid), "-o", "lstart="]);
  const bootTime = runLegacyIdentityCommand("/usr/sbin/sysctl", ["-n", "kern.boottime"]);
  return startedAt === undefined || bootTime === undefined
    ? undefined
    : `darwin:${bootTime}:${startedAt}`;
}

function readLegacyWindowsProcessStartIdentity(pid: number): string | undefined {
  const script =
    `$p = Get-Process -Id ${String(pid)} -ErrorAction Stop; ` +
    "$p.StartTime.ToUniversalTime().Ticks";
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script];
  const startedAt =
    runLegacyIdentityCommand("powershell.exe", args) ?? runLegacyIdentityCommand("pwsh.exe", args);
  return startedAt !== undefined && /^\d+$/u.test(startedAt) ? `win32:${startedAt}` : undefined;
}

function readLegacyPosixProcessStartIdentity(pid: number): string | undefined {
  const startedAt = runLegacyIdentityCommand("ps", ["-p", String(pid), "-o", "lstart="]);
  return startedAt === undefined ? undefined : `${process.platform}:${startedAt}`;
}

function runLegacyIdentityCommand(command: string, args: readonly string[]): string | undefined {
  try {
    const result = spawnSync(command, [...args], {
      encoding: "utf-8",
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
      shell: false,
      timeout: identityCommandTimeoutMs(),
      windowsHide: true,
    });
    const stdout = result.stdout.trim();
    return result.status === 0 && result.error === undefined && stdout.length > 0
      ? stdout
      : undefined;
  } catch {
    return undefined;
  }
}

function restoreTimeZone(timeZone: string | undefined): void {
  if (timeZone === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = timeZone;
  }
}

test("Windows identity only uses absolute PowerShell paths under SystemRoot / ProgramFiles", () => {
  const seen: string[] = [];
  const exists = (path: string) => {
    seen.push(path);
    return true;
  };
  assert.deepEqual(
    resolveTrustedWindowsPowerShellExecutables(
      { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" },
      exists,
    ),
    [
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    ],
  );
  assert.deepEqual(seen, [
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  ]);
  assert.deepEqual(
    resolveTrustedWindowsPowerShellExecutables({ SystemRoot: "Windows" }, () => true),
    [],
  );
  assert.deepEqual(
    resolveTrustedWindowsPowerShellExecutables({ SystemRoot: "C:\\Windows" }, () => false),
    [],
  );
  assert.deepEqual(
    resolveTrustedWindowsPowerShellExecutables({ PATH: "C:\\evil" }, () => true),
    [],
  );
});

test("identity command timeout is 8 s on Windows and 2 s elsewhere", () => {
  assert.equal(identityCommandTimeoutMs("win32"), 8_000);
  assert.equal(identityCommandTimeoutMs("darwin"), 2_000);
  assert.equal(identityCommandTimeoutMs("linux"), 2_000);
  assert.deepEqual(
    resolveTrustedWindowsPowerShellExecutables({ WINDIR: "D:\\Win" }, () => true),
    ["D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"],
  );
});

test(
  "Windows process identity works with cmdlet module autoloading disabled",
  { skip: process.platform !== "win32" },
  () => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "roll-identity-no-modules-"));
    try {
      const result = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--input-type=module",
          "--eval",
          `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = childProcess.spawnSync;
let probes = 0;
childProcess.spawnSync = function (command, args, options) {
  const altered = [...args];
  const commandIndex = altered.indexOf('-Command');
  if (commandIndex !== -1) {
    probes++;
    altered[commandIndex + 1] = "$PSModuleAutoLoadingPreference = 'None'; " + altered[commandIndex + 1];
  }
  return original(command, altered, options);
};
syncBuiltinESMExports();
const { readProcessStartToken, verifyProcessStartToken } = await import(${JSON.stringify(new URL("./process-identity.ts", import.meta.url).href)});
const token = readProcessStartToken(process.pid);
assert.ok(token, 'identity must not depend on Get-Process or module autoloading');
assert.equal(verifyProcessStartToken(process.pid, token).status, 'match');
assert.ok(probes >= 2, 'both reads must use the restricted PowerShell environment');
`,
        ],
        {
          encoding: "utf8",
          cwd: fixtureHome,
          env: {
            ...process.env,
            HOME: fixtureHome,
            USERPROFILE: fixtureHome,
            [WINDOWS_NATIVE_IDENTITY_DISABLE_ENV]: "1",
          },
          timeout: 30_000,
          windowsHide: true,
        },
      );
      assert.equal(result.status, 0, `${result.stderr}\n${String(result.error ?? "")}`);
    } finally {
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  },
);

test(
  "Windows identity ignores a PATH-resolved powershell.exe and runs the trusted SystemRoot executable",
  { skip: process.platform === "win32" },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "roll-trusted-powershell-"));
    const shadowDir = join(dir, "shadow");
    mkdirSync(shadowDir);
    const trustedName = [
      "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ].join("\\");
    const script = (ticks: string) => `#!/bin/sh\necho ${ticks}\n`;
    writeFileSync(join(shadowDir, "powershell.exe"), script("111111111111111111"), { mode: 0o755 });
    writeFileSync(join(shadowDir, "pwsh.exe"), script("222222222222222222"), { mode: 0o755 });
    writeFileSync(join(dir, trustedName), script("637000000000000000"), { mode: 0o755 });
    const originalCwd = process.cwd();
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    const envKeys = [
      "PATH",
      "SystemRoot",
      "SYSTEMROOT",
      "WINDIR",
      "ProgramFiles",
      "PROGRAMFILES",
    ] as const;
    const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    try {
      process.chdir(dir);
      for (const key of envKeys) {
        delete process.env[key];
      }
      process.env.PATH = `${shadowDir}:${dir}:${originalEnv.PATH ?? ""}`;
      process.env.SystemRoot = "C:\\Windows";
      Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
      assert.equal(
        readProcessStartToken(process.pid),
        `pst-v2:${createHash("sha256").update("win32-v2:637000000000000000").digest("hex")}`,
      );
    } finally {
      if (platformDescriptor !== undefined) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
      process.chdir(originalCwd);
      for (const key of envKeys) {
        const value = originalEnv[key];
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

for (const failureMode of ["exit", "timeout"] as const) {
  test(
    `Windows identity falls back to trusted PowerShell 7 after ${failureMode}`,
    { skip: process.platform === "win32" },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "roll-trusted-powershell-fallback-"));
      const windowsPowerShell = [
        "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ].join("\\");
      const powerShell7 = ["C:\\Program Files", "PowerShell", "7", "pwsh.exe"].join("\\");
      writeFileSync(
        join(dir, windowsPowerShell),
        failureMode === "timeout" ? "#!/bin/sh\nexec /bin/sleep 10\n" : "#!/bin/sh\nexit 1\n",
        { mode: 0o755 },
      );
      writeFileSync(join(dir, powerShell7), "#!/bin/sh\necho 637000000000000000\n", {
        mode: 0o755,
      });
      const originalCwd = process.cwd();
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
      const envKeys = [
        "PATH",
        "SystemRoot",
        "SYSTEMROOT",
        "WINDIR",
        "ProgramFiles",
        "PROGRAMFILES",
      ] as const;
      const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
      try {
        process.chdir(dir);
        for (const key of envKeys) {
          delete process.env[key];
        }
        process.env.PATH = `${dir}:${originalEnv.PATH ?? ""}`;
        process.env.SystemRoot = "C:\\Windows";
        process.env.ProgramFiles = "C:\\Program Files";
        Object.defineProperty(process, "platform", { configurable: true, value: "win32" });

        assert.equal(
          readProcessStartToken(process.pid),
          `pst-v2:${createHash("sha256").update("win32-v2:637000000000000000").digest("hex")}`,
        );
      } finally {
        if (platformDescriptor !== undefined) {
          Object.defineProperty(process, "platform", platformDescriptor);
        }
        process.chdir(originalCwd);
        for (const key of envKeys) {
          const value = originalEnv[key];
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

test(
  "Windows identity shares one 8 s deadline across trusted PowerShell candidates",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "roll-trusted-powershell-deadline-"));
    const windowsPowerShell = [
      "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ].join("\\");
    const powerShell7 = ["C:\\Program Files", "PowerShell", "7", "pwsh.exe"].join("\\");
    writeFileSync(join(dir, windowsPowerShell), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(join(dir, powerShell7), "#!/bin/sh\necho 637000000000000000\n", {
      mode: 0o755,
    });
    const originalCwd = process.cwd();
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    const envKeys = [
      "PATH",
      "SystemRoot",
      "SYSTEMROOT",
      "WINDIR",
      "ProgramFiles",
      "PROGRAMFILES",
    ] as const;
    const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    let clockRead = 0;
    t.mock.method(performance, "now", () => {
      const readings = [0, 1, 8_001] as const;
      const reading = readings[Math.min(clockRead, readings.length - 1)];
      clockRead += 1;
      return reading ?? 8_001;
    });
    try {
      process.chdir(dir);
      for (const key of envKeys) {
        delete process.env[key];
      }
      process.env.PATH = `${dir}:${originalEnv.PATH ?? ""}`;
      process.env.SystemRoot = "C:\\Windows";
      process.env.ProgramFiles = "C:\\Program Files";
      Object.defineProperty(process, "platform", { configurable: true, value: "win32" });

      assert.equal(readProcessStartToken(process.pid), undefined);
    } finally {
      if (platformDescriptor !== undefined) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
      process.chdir(originalCwd);
      for (const key of envKeys) {
        const value = originalEnv[key];
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("Windows identity short-circuits ESRCH without spawning PowerShell", (t) => {
  const expected = requireProcessStartToken(`pst-v2:${"a".repeat(64)}`);
  const dir = mkdtempSync(join(tmpdir(), "roll-esrch-short-circuit-"));
  const marker = join(dir, "invoked.txt");
  const windowsPowerShell = [
    "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  ].join("\\");
  if (process.platform !== "win32") {
    writeFileSync(
      join(dir, windowsPowerShell),
      `#!/bin/sh\necho invoked > ${JSON.stringify(marker)}\necho 637000000000000000\n`,
      { mode: 0o755 },
    );
  }
  const originalCwd = process.cwd();
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  const originalSystemRoot = process.env.SystemRoot;
  t.mock.method(process, "kill", () => {
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  });
  try {
    if (process.platform !== "win32") {
      process.chdir(dir);
      process.env.SystemRoot = "C:\\Windows";
      Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    }
    assert.equal(readProcessStartToken(process.pid), undefined);
    assert.deepEqual(verifyProcessStartToken(process.pid, expected), {
      status: PROCESS_START_TOKEN_VERIFICATION_STATUSES.MISMATCH,
      reason: PROCESS_START_TOKEN_VERIFICATION_REASONS.PROCESS_NOT_FOUND,
      currentProcessStartToken: undefined,
    });
    assert.equal(readFileSync(marker, { encoding: "utf8", flag: "a+" }), "");
  } finally {
    if (platformDescriptor !== undefined) {
      Object.defineProperty(process, "platform", platformDescriptor);
    }
    process.chdir(originalCwd);
    if (originalSystemRoot === undefined) {
      delete process.env.SystemRoot;
    } else {
      process.env.SystemRoot = originalSystemRoot;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readOwnProcessStartToken 仅缓存当前进程自身身份，不缓存其他 PID 核验", () => {
  const script = `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { createRequire, syncBuiltinESMExports } from 'node:module';

let spawnCalls = 0;
const originalSpawnSync = childProcess.spawnSync;
childProcess.spawnSync = function (command, args, options) {
  spawnCalls += 1;
  return originalSpawnSync.call(this, command, args, options);
};
syncBuiltinESMExports();

const {
  isWindowsNativeIdentityDisabled,
  readOwnProcessStartToken,
  readProcessStartToken,
  resolveTrustedWindowsNativeIdentityAddonPath,
  verifyProcessStartToken,
} = await import(${JSON.stringify(new URL("./process-identity.ts", import.meta.url).href)});

const nativeAddonPath =
  process.platform === 'win32' && !isWindowsNativeIdentityDisabled()
    ? resolveTrustedWindowsNativeIdentityAddonPath()
    : undefined;
const nativePids = [];
if (nativeAddonPath !== undefined) {
  const addon = createRequire(import.meta.url)(nativeAddonPath);
  const originalReadTicks = addon.readProcessStartTicks;
  addon.readProcessStartTicks = (pid) => {
    nativePids.push(pid);
    return originalReadTicks(pid);
  };
}

const first = readOwnProcessStartToken();
assert.ok(first);
const afterFirstSpawn = spawnCalls;
const afterFirstNative = nativePids.length;

const second = readOwnProcessStartToken();
assert.equal(second, first);
assert.equal(spawnCalls, afterFirstSpawn);
assert.equal(nativePids.length, afterFirstNative);

// External PID verification must never reuse the own-process cache.
const child = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
  stdio: 'ignore',
  windowsHide: true,
});
await once(child, 'spawn');
try {
  assert.ok(typeof child.pid === 'number' && child.pid > 0);
  const childToken = readProcessStartToken(child.pid);
  assert.ok(childToken);
  const differentToken = childToken.endsWith('0'.repeat(64))
    ? 'pst-v2:' + '1'.repeat(64)
    : 'pst-v2:' + '0'.repeat(64);

  const beforeVerifySpawn = spawnCalls;
  const beforeVerifyNative = nativePids.length;
  const verifyMatch = verifyProcessStartToken(child.pid, childToken);
  assert.equal(verifyMatch.status, 'match');
  const verifyMismatch = verifyProcessStartToken(child.pid, differentToken);
  assert.equal(verifyMismatch.status, 'mismatch');

  if (nativeAddonPath !== undefined) {
    assert.equal(spawnCalls, 0, 'native Win32 path must not spawn PowerShell');
    assert.equal(nativePids.length - beforeVerifyNative, 2, 'external verify must probe native addon each time');
  } else if (process.platform === 'darwin' || process.platform === 'win32') {
    assert.ok(spawnCalls > beforeVerifySpawn, 'fallback path must probe external PID live');
  }

  const exited = once(child, 'exit');
  child.kill();
  await exited;
  const afterExit = verifyProcessStartToken(child.pid, childToken);
  assert.equal(afterExit.status, 'mismatch');
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
  }
}
`;
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "-e", script], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Windows 原生进程身份模块仅从包内信任路径加载并支持环境变量禁用开关", () => {
  assert.equal(isWindowsNativeIdentityDisabled({}), false);
  assert.equal(
    isWindowsNativeIdentityDisabled({ [WINDOWS_NATIVE_IDENTITY_DISABLE_ENV]: "0" }),
    false,
  );
  assert.equal(
    isWindowsNativeIdentityDisabled({ [WINDOWS_NATIVE_IDENTITY_DISABLE_ENV]: "1" }),
    true,
  );

  const distPreferred = resolveTrustedWindowsNativeIdentityAddonPath({
    arch: "arm64",
    packageRoot: "/mock/core",
    exists: () => true,
  });
  assert.equal(
    distPreferred,
    join("/mock/core", "dist", "native", "win32-arm64", "process-identity.node"),
  );

  const prebuiltFallback = resolveTrustedWindowsNativeIdentityAddonPath({
    arch: "x64",
    packageRoot: "/mock/core",
    exists: (candidate) => candidate.includes("prebuilt"),
  });
  assert.equal(
    prebuiltFallback,
    join("/mock/core", "native", "prebuilt", "win32-x64", "process-identity.node"),
  );

  assert.equal(
    resolveTrustedWindowsNativeIdentityAddonPath({
      arch: "ia32",
      packageRoot: "/mock/core",
      exists: () => true,
    }),
    undefined,
  );

  // 确认仓库内预编译产物在当前工作区可读且满足 PE/N-API 导出格式
  for (const [arch, expectedMachine] of [
    ["x64", 0x8664],
    ["arm64", 0xaa64],
  ] as const) {
    const addonPath = resolveTrustedWindowsNativeIdentityAddonPath({ arch });
    assert.ok(addonPath, `missing prebuilt Win32 addon for ${arch}`);
    const bytes = readFileSync(addonPath);
    assert.equal(bytes[0], 0x4d);
    assert.equal(bytes[1], 0x5a);
    const peOffset = bytes.readUInt32LE(0x3c);
    assert.equal(bytes.readUInt16LE(peOffset + 4), expectedMachine);
    const ascii = bytes.toString("latin1");
    assert.ok(ascii.includes("napi_register_module_v1"));
    assert.ok(ascii.includes("node_api_module_get_api_version_v1"));
  }
});

test(
  "Windows 原生模块与 PowerShell 生成逐位一致的 pst-v2 token 且零子进程 spawn",
  { skip: process.platform !== "win32" },
  () => {
    const script = `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

let spawnCalls = 0;
const original = childProcess.spawnSync;
childProcess.spawnSync = function (command, args, options) {
  spawnCalls += 1;
  return original.call(this, command, args, options);
};
syncBuiltinESMExports();

const {
  readProcessStartToken,
  verifyProcessStartToken,
  WINDOWS_NATIVE_IDENTITY_DISABLE_ENV,
} = await import(${JSON.stringify(new URL("./process-identity.ts", import.meta.url).href)});

delete process.env[WINDOWS_NATIVE_IDENTITY_DISABLE_ENV];
const nativeToken = readProcessStartToken(process.pid);
assert.ok(nativeToken, 'native Win32 addon must produce a pst-v2 token');
assert.equal(spawnCalls, 0, 'native Win32 identity must not spawn PowerShell');
assert.equal(verifyProcessStartToken(process.pid, nativeToken).status, 'match');
assert.equal(spawnCalls, 0, 'native Win32 verify must not spawn PowerShell');

process.env[WINDOWS_NATIVE_IDENTITY_DISABLE_ENV] = '1';
const psToken = readProcessStartToken(process.pid);
assert.ok(psToken, 'PowerShell fallback must produce a pst-v2 token');
assert.ok(spawnCalls >= 1, 'disabled native mode must exercise PowerShell fallback');
assert.equal(nativeToken, psToken, 'native and PowerShell tokens must be bit-for-bit identical');
`;
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "-e", script], {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  },
);

test(
  "Windows 原生模块对已退出但仍被持有句柄的僵尸 PID（含退出码 259）绝不误判为存活",
  { skip: process.platform !== "win32" },
  () => {
    const script = `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createInterface } from 'node:readline';

const {
  readProcessStartToken,
  resolveTrustedWindowsPowerShellExecutables,
  verifyProcessStartToken,
  WINDOWS_NATIVE_IDENTITY_DISABLE_ENV,
} = await import(${JSON.stringify(new URL("./process-identity.ts", import.meta.url).href)});

delete process.env[WINDOWS_NATIVE_IDENTITY_DISABLE_ENV];
const [psExe] = resolveTrustedWindowsPowerShellExecutables();
assert.ok(psExe, 'trusted PowerShell executable required for zombie handle fixture');

// Spawn a child with exit code 259 (STILL_ACTIVE), keep its OS handle open in PowerShell
// after exit so OpenProcess() still succeeds on the zombie PID, and verify native rejects it.
const psScript = [
  "$ErrorActionPreference = 'Stop'",
  "$psi = New-Object System.Diagnostics.ProcessStartInfo",
  "$psi.FileName = '" + process.execPath.replace(/'/g, "''") + "'",
  "$psi.Arguments = '-e setTimeout(()=>process.exit(259),200)'",
  "$psi.UseShellExecute = $false",
  "$p = [System.Diagnostics.Process]::Start($psi)",
  "[Console]::Out.WriteLine('ALIVE:' + $p.Id)",
  "[Console]::Out.Flush()",
  "$p.WaitForExit()",
  "[Console]::Out.WriteLine('EXITED:' + $p.Id + ':' + $p.ExitCode)",
  "[Console]::Out.Flush()",
  "[void][Console]::In.ReadLine()",
  "$p.Dispose()",
].join('; ');

const holder = childProcess.spawn(
  psExe,
  ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript],
  { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
);
const rl = createInterface({ input: holder.stdout });
try {
  let alivePid = 0;
  let aliveToken;
  for await (const line of rl) {
    if (line.startsWith('ALIVE:')) {
      alivePid = Number(line.slice('ALIVE:'.length).trim());
      aliveToken = readProcessStartToken(alivePid);
      assert.ok(aliveToken, 'live child must yield a native pst-v2 token');
      assert.equal(verifyProcessStartToken(alivePid, aliveToken).status, 'match');
    } else if (line.startsWith('EXITED:')) {
      const parts = line.split(':');
      assert.equal(Number(parts[1]), alivePid);
      assert.equal(Number(parts[2]), 259);
      assert.equal(
        readProcessStartToken(alivePid),
        undefined,
        'exited zombie PID with held handle and exit code 259 must not return a live token',
      );
      const verification = verifyProcessStartToken(alivePid, aliveToken);
      assert.notEqual(verification.status, 'match');
      holder.stdin.write('release\\n');
      break;
    }
  }
  assert.ok(alivePid > 0 && aliveToken !== undefined);
} finally {
  rl.close();
  holder.stdin.end();
  holder.kill();
}
`;
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "-e", script], {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  },
);
