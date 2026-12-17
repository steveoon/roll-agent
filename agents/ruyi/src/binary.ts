import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";

export interface ResolvedAgentDesktopBinary {
  readonly binaryPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly source: "env" | "bundled" | "path";
  readonly packageVersion?: string;
}

const PLATFORM_BINARY_NAMES: Readonly<Record<string, string>> = {
  "darwin-arm64": "agent-desktop-darwin-arm64",
  "darwin-x64": "agent-desktop-darwin-x64",
  "linux-arm64": "agent-desktop-linux-arm64",
  "linux-x64": "agent-desktop-linux-x64",
  "win32-arm64": "agent-desktop-win32-arm64.exe",
  "win32-x64": "agent-desktop-win32-x64.exe",
};

const MACOS_HELPER_ENV = "AGENT_DESKTOP_MACOS_HELPER_PATH";

function ensureExecutable(filePath: string, platform: NodeJS.Platform): void {
  if (platform === "win32") {
    return;
  }
  try {
    accessSync(filePath, constants.X_OK);
  } catch {
    chmodSync(filePath, 0o755);
  }
}

function readPackageVersion(packageJsonPath: string): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require(packageJsonPath) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

export interface ResolveBinaryOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly resolvePackageJson?: () => string | undefined;
}

function defaultResolvePackageJson(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    return require.resolve("agent-desktop/package.json");
  } catch {
    return undefined;
  }
}

/**
 * 解析 agent-desktop 原生二进制路径。
 * 优先级：AGENT_DESKTOP_BIN 环境变量 → 随包安装的原生二进制（免 Node 启动壳，零 postinstall 依赖）→ PATH 兜底。
 */
export function resolveAgentDesktopBinary(
  options: ResolveBinaryOptions = {},
): ResolvedAgentDesktopBinary {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  const explicitBin = env["AGENT_DESKTOP_BIN"]?.trim();
  if (explicitBin) {
    const helperOverride = env[MACOS_HELPER_ENV]?.trim();
    return {
      binaryPath: explicitBin,
      env: helperOverride ? { [MACOS_HELPER_ENV]: helperOverride } : {},
      source: "env",
    };
  }

  const packageJsonPath = (options.resolvePackageJson ?? defaultResolvePackageJson)();
  if (packageJsonPath) {
    const binDir = join(dirname(packageJsonPath), "bin");
    const key = `${platform}-${arch}`;
    const nativeName = PLATFORM_BINARY_NAMES[key];
    const packageVersion = readPackageVersion(packageJsonPath);

    if (nativeName) {
      const nativePath = join(binDir, nativeName);
      if (existsSync(nativePath)) {
        ensureExecutable(nativePath, platform);
        const extraEnv: Record<string, string> = {};

        if (platform === "darwin") {
          const override = env[MACOS_HELPER_ENV]?.trim();
          const helperPath =
            override && isAbsolute(override)
              ? override
              : [
                  join(binDir, `agent-desktop-macos-helper-${key}`),
                  join(binDir, "agent-desktop-macos-helper"),
                ].find((candidate) => existsSync(candidate));
          if (helperPath) {
            ensureExecutable(helperPath, platform);
            extraEnv[MACOS_HELPER_ENV] = helperPath;
          }
        } else if (platform === "linux") {
          const linuxHelper = [
            join(binDir, "agent-desktop-linux-clipboard-owner"),
            join(binDir, `agent-desktop-linux-clipboard-owner-${key}`),
          ].find((candidate) => existsSync(candidate));
          if (linuxHelper) {
            ensureExecutable(linuxHelper, platform);
          }
        }

        return {
          binaryPath: nativePath,
          env: extraEnv,
          source: "bundled",
          ...(packageVersion !== undefined ? { packageVersion } : {}),
        };
      }
    }

    const fallbackLauncher = join(
      binDir,
      platform === "win32" ? "agent-desktop.cmd" : "agent-desktop",
    );
    if (existsSync(fallbackLauncher)) {
      ensureExecutable(fallbackLauncher, platform);
      return {
        binaryPath: fallbackLauncher,
        env: {},
        source: "bundled",
        ...(packageVersion !== undefined ? { packageVersion } : {}),
      };
    }
  }

  return {
    binaryPath: platform === "win32" ? "agent-desktop.exe" : "agent-desktop",
    env: {},
    source: "path",
  };
}
