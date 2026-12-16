import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveAgentDesktopBinary } from "./binary.ts";

describe("resolveAgentDesktopBinary", () => {
  it("prefers AGENT_DESKTOP_BIN when explicitly set", () => {
    const resolved = resolveAgentDesktopBinary({
      env: {
        AGENT_DESKTOP_BIN: "/custom/agent-desktop",
        AGENT_DESKTOP_MACOS_HELPER_PATH: "/custom/helper",
      },
      platform: "darwin",
      arch: "arm64",
      resolvePackageJson: () => undefined,
    });
    assert.equal(resolved.source, "env");
    assert.equal(resolved.binaryPath, "/custom/agent-desktop");
    assert.equal(resolved.env["AGENT_DESKTOP_MACOS_HELPER_PATH"], "/custom/helper");
  });

  it("resolves bundled macOS native binary and helper directly without postinstall", () => {
    const dir = mkdtempSync(join(tmpdir(), "ruyi-bin-test-"));
    try {
      const binDir = join(dir, "bin");
      mkdirSync(binDir, { recursive: true });
      const pkgPath = join(dir, "package.json");
      const nativeBin = join(binDir, "agent-desktop-darwin-arm64");
      const helperBin = join(binDir, "agent-desktop-macos-helper-darwin-arm64");
      writeFileSync(pkgPath, JSON.stringify({ name: "agent-desktop", version: "1.4.0" }));
      writeFileSync(nativeBin, "#!/bin/sh\n");
      writeFileSync(helperBin, "#!/bin/sh\n");

      const resolved = resolveAgentDesktopBinary({
        env: {},
        platform: "darwin",
        arch: "arm64",
        resolvePackageJson: () => pkgPath,
      });

      assert.equal(resolved.source, "bundled");
      assert.equal(resolved.binaryPath, nativeBin);
      assert.equal(resolved.env["AGENT_DESKTOP_MACOS_HELPER_PATH"], helperBin);
      assert.equal(resolved.packageVersion, "1.4.0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to PATH when package is unavailable", () => {
    const resolved = resolveAgentDesktopBinary({
      env: {},
      platform: "win32",
      arch: "x64",
      resolvePackageJson: () => undefined,
    });
    assert.equal(resolved.source, "path");
    assert.equal(resolved.binaryPath, "agent-desktop.exe");
  });
});
