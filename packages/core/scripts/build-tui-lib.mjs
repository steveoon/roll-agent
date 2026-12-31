#!/usr/bin/env node
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

const coreRoot = resolve(import.meta.dirname, "..");
const distDir = join(coreRoot, "dist");
const tuiDistDir = join(distDir, "cli/chat/tui");
const entryPath = join(coreRoot, "src/cli/chat/tui/lib.ts");
const outFile = join(tuiDistDir, "lib.js");
const noticesFile = join(tuiDistDir, "THIRD_PARTY_NOTICES.txt");

const BARE_TUI_IMPORT_RE = /(?:from\s+|import\s*\(\s*)["']tui(?:\/[^"']*)?["']/u;
const RELATIVE_IMPORT_RE = /(?:from\s+|import\s*\(\s*)["'](\.\.?\/[^"']+)["']/gu;

function extractUnicodeNotice(widthDataSource) {
  const lines = widthDataSource
    .split(/\r?\n/u)
    .slice(0, 12)
    .filter((line) => line.startsWith("//"))
    .map((line) => line.replace(/^\/\/\s?/u, ""));
  const notice = lines.join("\n").trim();
  assert.ok(
    notice.includes("Unicode License v3"),
    "Expected Unicode License v3 notice in tui width-data.js header",
  );
  return notice;
}

async function buildNotices(tuiPackageDir) {
  const manifest = JSON.parse(await readFile(join(tuiPackageDir, "package.json"), "utf8"));
  const apacheLicense = (await readFile(join(tuiPackageDir, "LICENSE"), "utf8")).trim();
  assert.ok(
    apacheLicense.includes("Apache License") && apacheLicense.includes("Version 2.0"),
    "Expected Apache License 2.0 text in tui/LICENSE",
  );

  const widthDataSource = await readFile(join(tuiPackageDir, "dist/text/width-data.js"), "utf8");
  const unicodeNotice = extractUnicodeNotice(widthDataSource);

  return [
    "THIRD-PARTY SOFTWARE NOTICES",
    "",
    "The bundled Roll Chat TUI runtime (dist/cli/chat/tui/lib.js) includes",
    "the third-party software and data listed below. These notices apply only",
    "to those third-party components and do not state a license for Roll itself.",
    "",
    "-------------------------------------------------------------------------------",
    `${manifest.name}@${manifest.version} (Apache-2.0)`,
    "-------------------------------------------------------------------------------",
    "",
    apacheLicense,
    "",
    "-------------------------------------------------------------------------------",
    "Unicode Character Database (Unicode License v3)",
    "-------------------------------------------------------------------------------",
    "",
    unicodeNotice,
    "",
  ].join("\n");
}

async function removePrivateTuiDeclarations() {
  const entries = await readdir(tuiDistDir, { recursive: true });
  let removed = 0;
  for (const entry of entries) {
    if (entry.endsWith(".d.ts") || entry.endsWith(".d.ts.map")) {
      await rm(join(tuiDistDir, entry), { force: true });
      removed += 1;
    }
  }
  return removed;
}

async function assertCleanDistReferences() {
  const entries = await readdir(distDir, { recursive: true });
  for (const entry of entries) {
    const fullPath = join(distDir, entry);
    const isJs = entry.endsWith(".js") || entry.endsWith(".mjs");
    const isDts = entry.endsWith(".d.ts");
    if (!isJs && !isDts) {
      continue;
    }

    const content = await readFile(fullPath, "utf8");
    assert.ok(
      !BARE_TUI_IMPORT_RE.test(content),
      `Unexpected bare "tui" import remaining in dist/${entry}`,
    );

    if (isDts) {
      for (const match of content.matchAll(RELATIVE_IMPORT_RE)) {
        const specifier = match[1];
        if (!specifier) continue;
        const resolvedTarget = resolve(dirname(fullPath), specifier);
        const relToTui = relative(tuiDistDir, resolvedTarget);
        const pointsIntoPrivateTui =
          relToTui === "" || (!relToTui.startsWith("..") && relToTui !== "..");
        assert.ok(
          !pointsIntoPrivateTui,
          `Dangling declaration reference to private cli/chat/tui in dist/${entry}: ${specifier}`,
        );
      }
    }
  }
}

async function locateTuiPackageDir(metafile) {
  for (const inputPath of Object.keys(metafile.inputs)) {
    const segments = inputPath.split(/[\\/]/u);
    if (!segments.includes("node_modules")) {
      continue;
    }
    let directory = dirname(resolve(coreRoot, inputPath));
    for (;;) {
      try {
        const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
        if (manifest.name === "tui") {
          return directory;
        }
      } catch (error) {
        if (error.code !== "ENOENT") {
          throw error;
        }
      }
      const parent = dirname(directory);
      if (parent === directory) {
        break;
      }
      directory = parent;
    }
  }
  throw new Error("Could not locate bundled tui package directory from esbuild metafile");
}

async function main() {
  await mkdir(tuiDistDir, { recursive: true });

  const result = await build({
    absWorkingDir: coreRoot,
    entryPoints: [entryPath],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    minify: true,
    sourcemap: false,
    legalComments: "none",
    metafile: true,
  });

  const externalImports = Object.values(result.metafile.outputs).flatMap((output) =>
    output.imports.filter((item) => item.external).map((item) => item.path),
  );
  for (const specifier of externalImports) {
    assert.ok(
      specifier.startsWith("node:"),
      `Unexpected non-builtin external import in dist/cli/chat/tui/lib.js: ${specifier}`,
    );
  }

  for (const inputPath of Object.keys(result.metafile.inputs)) {
    const normalized = inputPath.replaceAll("\\", "/");
    assert.ok(
      !normalized.includes("scriptc"),
      `Unexpected scriptc input bundled into dist/cli/chat/tui/lib.js: ${normalized}`,
    );
    assert.ok(
      !normalized.includes("tui/dist/cli/"),
      `Unexpected tui CLI input bundled into dist/cli/chat/tui/lib.js: ${normalized}`,
    );
  }

  const tuiPackageDir = await locateTuiPackageDir(result.metafile);
  const removedDts = await removePrivateTuiDeclarations();
  const notices = await buildNotices(tuiPackageDir);
  await writeFile(noticesFile, notices, "utf8");
  await assertCleanDistReferences();

  const outMeta = Object.values(result.metafile.outputs)[0];
  const sizeKb = outMeta ? (outMeta.bytes / 1024).toFixed(1) : "?";
  console.log(
    `  Bundled tui runtime: dist/cli/chat/tui/lib.js (${sizeKb} kB), removed ${String(removedDts)} private .d.ts file(s)`,
  );
}

main().catch((error) => {
  console.error("build-tui-lib.mjs failed:", error);
  process.exit(1);
});
