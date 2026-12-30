#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { cp, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const coreRoot = resolve(import.meta.dirname, "..");
const sourceDir = join(coreRoot, "native/darwin/roll-server");
const sourceFile = join(sourceDir, "main.swift");
const infoPlistSource = join(sourceDir, "Info.plist");
const entitlementsSource = join(sourceDir, "entitlements.plist");
const iconIcnsSource = join(sourceDir, "AppIcon.icns");
const svgIconSource = join(coreRoot, "ui/src/roll-mark.svg");
const prebuiltAppDir = join(coreRoot, "native/prebuilt/darwin/Roll Server.app");
const distAppDir = join(coreRoot, "dist/native/darwin/Roll Server.app");

const MACH_O_MAGICS = new Set([
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
  0xcafebabe, // FAT_MAGIC
  0xbebafeca, // FAT_CIGAM
]);

function runChecked(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    shell: false,
    ...options,
  });
  if (result.error !== undefined || result.status !== 0) {
    const detail =
      result.error?.message ?? result.stderr?.trim() ?? `exit ${String(result.status)}`;
    throw new Error(`${command} ${args.join(" ")} failed: ${detail}`);
  }
  return result.stdout ?? "";
}

function hasCommand(command, args = ["--version"]) {
  const result = spawnSync(command, args, { stdio: "ignore", shell: false });
  return result.error === undefined && result.status === 0;
}

export async function verifyRollServerBundle(appDir) {
  const executablePath = join(appDir, "Contents/MacOS/RollServer");
  const infoPlistPath = join(appDir, "Contents/Info.plist");
  if (!existsSync(executablePath)) {
    throw new Error(`Missing RollServer executable in ${appDir}`);
  }
  if (!existsSync(infoPlistPath)) {
    throw new Error(`Missing Info.plist in ${appDir}`);
  }
  const bytes = await readFile(executablePath);
  if (bytes.length < 4) {
    throw new Error(`RollServer executable is truncated: ${executablePath}`);
  }
  const magic = bytes.readUInt32BE(0);
  if (!MACH_O_MAGICS.has(magic)) {
    throw new Error(`Invalid Mach-O magic 0x${magic.toString(16)} in ${executablePath}`);
  }
  const plist = await readFile(infoPlistPath, "utf8");
  if (!plist.includes("<string>com.roll-agent.server</string>")) {
    throw new Error(`Unexpected CFBundleIdentifier in ${infoPlistPath}`);
  }
}

async function generateAppIconIfPossible(workDir, targetIcnsPath) {
  if (existsSync(iconIcnsSource)) {
    await cp(iconIcnsSource, targetIcnsPath);
    return true;
  }
  const hasIconutil = existsSync("/usr/bin/iconutil") || hasCommand("which", ["iconutil"]);
  if (!existsSync(svgIconSource) || !hasIconutil || !hasCommand("swift", ["--version"])) {
    return false;
  }
  // Render vector icon via CoreGraphics (exact match of roll-mark.svg geometry) into iconset -> icns.
  const iconsetDir = join(workDir, "AppIcon.iconset");
  await mkdir(iconsetDir, { recursive: true });
  const renderScript = join(workDir, "render-icon.swift");
  await writeFile(
    renderScript,
    `import AppKit
import CoreGraphics
import Foundation

let outDir = CommandLine.arguments[1]
let specs: [(String, Int)] = [
  ("icon_16x16.png", 16),
  ("icon_16x16@2x.png", 32),
  ("icon_32x32.png", 32),
  ("icon_32x32@2x.png", 64),
  ("icon_128x128.png", 128),
  ("icon_128x128@2x.png", 256),
  ("icon_256x256.png", 256),
  ("icon_256x256@2x.png", 512),
  ("icon_512x512.png", 512),
  ("icon_512x512@2x.png", 1024),
]

func drawIcon(size: Int) -> Data? {
  guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: size,
    pixelsHigh: size,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
  ) else { return nil }

  NSGraphicsContext.saveGraphicsState()
  guard let ctx = NSGraphicsContext(bitmapImageRep: rep)?.cgContext else { return nil }
  let s = CGFloat(size) / 64.0
  ctx.translateBy(x: 0, y: CGFloat(size))
  ctx.scaleBy(x: s, y: -s)

  // Outer macOS icon tile (#09090b) with subtle padding so it matches Roll Desktop
  let outer = CGPath(roundedRect: CGRect(x: 5, y: 5, width: 54, height: 54), cornerWidth: 12, cornerHeight: 12, transform: nil)
  ctx.setFillColor(red: 9.0/255.0, green: 9.0/255.0, blue: 11.0/255.0, alpha: 1.0)
  ctx.addPath(outer)
  ctx.fillPath()

  // Inner signature Roll orange tile (#ff5e00)
  let inner = CGPath(roundedRect: CGRect(x: 11, y: 11, width: 42, height: 42), cornerWidth: 8, cornerHeight: 8, transform: nil)
  ctx.setFillColor(red: 1.0, green: 94.0/255.0, blue: 0.0, alpha: 1.0)
  ctx.addPath(inner)
  ctx.fillPath()

  // Exact SVG R path from roll-mark.svg (scaled subtly inside inner tile)
  let rPath = CGMutablePath()
  rPath.move(to: CGPoint(x: 23, y: 20))
  rPath.addLine(to: CGPoint(x: 35, y: 20))
  rPath.addCurve(to: CGPoint(x: 48, y: 31), control1: CGPoint(x: 43, y: 20), control2: CGPoint(x: 48, y: 24))
  rPath.addCurve(to: CGPoint(x: 40, y: 41), control1: CGPoint(x: 48, y: 36), control2: CGPoint(x: 45, y: 40))
  rPath.addLine(to: CGPoint(x: 49, y: 52))
  rPath.addLine(to: CGPoint(x: 39, y: 52))
  rPath.addLine(to: CGPoint(x: 32, y: 42))
  rPath.addLine(to: CGPoint(x: 31, y: 42))
  rPath.addLine(to: CGPoint(x: 31, y: 52))
  rPath.addLine(to: CGPoint(x: 23, y: 52))
  rPath.closeSubpath()

  rPath.move(to: CGPoint(x: 31, y: 27))
  rPath.addLine(to: CGPoint(x: 31, y: 35))
  rPath.addLine(to: CGPoint(x: 35, y: 35))
  rPath.addCurve(to: CGPoint(x: 40, y: 31), control1: CGPoint(x: 38, y: 35), control2: CGPoint(x: 40, y: 34))
  rPath.addCurve(to: CGPoint(x: 35, y: 27), control1: CGPoint(x: 40, y: 29), control2: CGPoint(x: 38, y: 27))
  rPath.closeSubpath()

  ctx.saveGState()
  // Center the 26x32 monogram inside the 42x42 inner tile
  ctx.translateBy(x: 32, y: 32)
  ctx.scaleBy(x: 0.86, y: 0.86)
  ctx.translateBy(x: -35.5, y: -36)
  ctx.setFillColor(red: 5.0/255.0, green: 5.0/255.0, blue: 6.0/255.0, alpha: 1.0)
  ctx.addPath(rPath)
  ctx.fillPath(using: .evenOdd)
  ctx.restoreGState()
  NSGraphicsContext.restoreGraphicsState()
  return rep.representation(using: .png, properties: [:])
}

for (name, px) in specs {
  if let png = drawIcon(size: px) {
    try png.write(to: URL(fileURLWithPath: outDir).appendingPathComponent(name))
  }
}
`,
    "utf8",
  );
  const moduleCacheDir = join(workDir, "swift-module-cache");
  await mkdir(moduleCacheDir, { recursive: true });
  runChecked("swift", ["-module-cache-path", moduleCacheDir, renderScript, iconsetDir], {
    env: { ...process.env, CLANG_MODULE_CACHE_PATH: moduleCacheDir },
  });
  runChecked("iconutil", ["-c", "icns", iconsetDir, "-o", targetIcnsPath]);
  return existsSync(targetIcnsPath);
}

async function compileRollServerBundle(targetAppDir, options = {}) {
  const baseTmp = existsSync("/tmp") ? "/tmp" : tmpdir();
  const workDir = await mkdtemp(join(baseTmp, "roll-server-build-"));
  try {
    const universal = options.universal !== false;
    const macOsDir = join(targetAppDir, "Contents/MacOS");
    const resourcesDir = join(targetAppDir, "Contents/Resources");
    const moduleCacheDir = join(workDir, "swift-module-cache");
    await rm(targetAppDir, { recursive: true, force: true });
    await mkdir(macOsDir, { recursive: true });
    await mkdir(resourcesDir, { recursive: true });
    await mkdir(moduleCacheDir, { recursive: true });

    const commonFlags = [
      "-O",
      "-whole-module-optimization",
      "-module-cache-path",
      moduleCacheDir,
      "-framework",
      "AppKit",
      "-framework",
      "ApplicationServices",
      "-framework",
      "CoreGraphics",
      "-framework",
      "CoreServices",
      "-framework",
      "ScreenCaptureKit",
      "-framework",
      "Security",
      sourceFile,
    ];
    const buildEnv = { ...process.env, CLANG_MODULE_CACHE_PATH: moduleCacheDir };
    const finalBin = join(macOsDir, "RollServer");

    if (universal && hasCommand("lipo", ["-info", "/usr/bin/true"])) {
      const arm64Bin = join(workDir, "RollServer-arm64");
      const x86Bin = join(workDir, "RollServer-x86_64");
      runChecked("swiftc", ["-target", "arm64-apple-macos13.0", ...commonFlags, "-o", arm64Bin], {
        env: buildEnv,
      });
      runChecked("swiftc", ["-target", "x86_64-apple-macos13.0", ...commonFlags, "-o", x86Bin], {
        env: buildEnv,
      });
      runChecked("lipo", ["-create", arm64Bin, x86Bin, "-output", finalBin]);
    } else {
      const hostArch = process.arch === "arm64" ? "arm64" : "x86_64";
      runChecked(
        "swiftc",
        ["-target", `${hostArch}-apple-macos13.0`, ...commonFlags, "-o", finalBin],
        { env: buildEnv },
      );
    }
    await chmod(finalBin, 0o755);

    await cp(infoPlistSource, join(targetAppDir, "Contents/Info.plist"));
    const icnsDst = join(resourcesDir, "AppIcon.icns");
    const builtIcon = await generateAppIconIfPossible(workDir, icnsDst);
    if (builtIcon && options.saveIconToSource && !existsSync(iconIcnsSource)) {
      await cp(icnsDst, iconIcnsSource);
    }

    const signIdentity = process.env["ROLL_APPLE_SIGN_IDENTITY"]?.trim();
    const entitlementArgs = existsSync(entitlementsSource)
      ? ["--entitlements", entitlementsSource]
      : [];
    if (signIdentity) {
      runChecked("codesign", [
        "--force",
        "--deep",
        "--options",
        "runtime",
        "--timestamp",
        ...entitlementArgs,
        "--sign",
        signIdentity,
        targetAppDir,
      ]);
    } else {
      runChecked("codesign", [
        "--force",
        "--deep",
        ...entitlementArgs,
        "--sign",
        "-",
        targetAppDir,
      ]);
    }

    await verifyRollServerBundle(targetAppDir);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const rebuildPrebuilt = process.argv.includes("--rebuild-prebuilt");
  await rm(distAppDir, { recursive: true, force: true });

  if (!rebuildPrebuilt && existsSync(join(prebuiltAppDir, "Contents/MacOS/RollServer"))) {
    await verifyRollServerBundle(prebuiltAppDir);
    await mkdir(resolve(distAppDir, ".."), { recursive: true });
    await cp(prebuiltAppDir, distAppDir, { recursive: true });
    console.log("  Copied prebuilt macOS Roll Server.app");
    return;
  }

  if (process.platform !== "darwin" || !hasCommand("swiftc", ["--version"])) {
    if (rebuildPrebuilt) {
      throw new Error("macOS with swiftc is required to rebuild Roll Server.app");
    }
    console.log("  Skipped macOS Roll Server.app build (non-macOS host or missing swiftc)");
    return;
  }

  await mkdir(resolve(distAppDir, ".."), { recursive: true });
  await compileRollServerBundle(distAppDir, { universal: true, saveIconToSource: rebuildPrebuilt });
  if (rebuildPrebuilt) {
    await rm(prebuiltAppDir, { recursive: true, force: true });
    await mkdir(resolve(prebuiltAppDir, ".."), { recursive: true });
    await cp(distAppDir, prebuiltAppDir, { recursive: true });
  }
  console.log(
    `  Compiled macOS Roll Server.app (${process.env["ROLL_APPLE_SIGN_IDENTITY"]?.trim() ? "signed" : "adhoc"})`,
  );
}

const entryPointUrl =
  process.argv[1] !== undefined ? pathToFileURL(resolve(process.argv[1])).href : undefined;

if (import.meta.url === entryPointUrl) {
  main().catch((error) => {
    console.error("build-darwin-roll-server.mjs failed:", error);
    process.exit(1);
  });
}
