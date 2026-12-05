#!/usr/bin/env node
import { build } from "esbuild";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const coreRoot = resolve(import.meta.dirname, "..");
const outdir = join(coreRoot, "dist/runtime-serve");
const loadMcpClientManagerPath = resolve(coreRoot, "src/mcp/load-client-manager.ts");

const RIPGREP_VIRTUAL_NAMESPACE = "roll-ripgrep-resolver";
const RIPGREP_SHIM_SOURCE = `
import { createRequire } from "node:module";

function resolveRgBinaryPath() {
  const arch = process.env.npm_config_arch || process.arch;
  const binaryName = process.platform === "win32" ? "rg.exe" : "rg";
  const platformPkg = \`@vscode/ripgrep-\${process.platform}-\${arch}\`;
  const localRequire = createRequire(import.meta.url);

  let rgEntryPath;
  try {
    rgEntryPath = localRequire.resolve("@vscode/ripgrep");
  } catch {
    const runtimeEntryPath = localRequire.resolve("@roll-agent/runtime/preflight");
    rgEntryPath = createRequire(runtimeEntryPath).resolve("@vscode/ripgrep");
  }

  const rgRequire = createRequire(rgEntryPath);
  try {
    return rgRequire.resolve(\`\${platformPkg}/bin/\${binaryName}\`);
  } catch {
    throw new Error(
      \`Could not find \${platformPkg}. Ensure optionalDependencies are installed for this platform (\${process.platform}-\${arch}).\`,
    );
  }
}

export const rgPath = resolveRgBinaryPath();
`;

/** Keep MCP client-manager lazy-loaded as a split chunk inside the same bundle graph so class identity and AsyncLocalStorage remain shared. */
const mcpClientManagerSplitPlugin = {
  name: "roll-split-mcp-client-manager",
  setup(pluginBuild) {
    pluginBuild.onLoad({ filter: /load-client-manager\.ts$/ }, (args) => {
      if (resolve(args.path) !== loadMcpClientManagerPath) {
        return undefined;
      }
      return {
        contents:
          'export function loadMcpClientManager() { return import("./client-manager.ts"); }\n',
        loader: "ts",
        resolveDir: dirname(args.path),
      };
    });
  },
};

/** Resolve @vscode/ripgrep dynamically at runtime across pnpm, npm, standalone, and desktop payloads. */
const ripgrepResolverPlugin = {
  name: "roll-resolve-vscode-ripgrep",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^@vscode\/ripgrep$/ }, () => ({
      path: "@vscode/ripgrep",
      namespace: RIPGREP_VIRTUAL_NAMESPACE,
    }));
    pluginBuild.onLoad({ filter: /.*/, namespace: RIPGREP_VIRTUAL_NAMESPACE }, () => ({
      contents: RIPGREP_SHIM_SOURCE,
      loader: "js",
    }));
  },
};

async function collectThirdPartyNotices(metafile) {
  const notices = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const segments = input.split(/[\\/]/u);
    if (!segments.includes("node_modules")) {
      continue;
    }
    let directory = dirname(resolve(coreRoot, input));
    for (;;) {
      try {
        const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
        // Subpath manifests can declare module format without identifying a package (e.g., Zod 4).
        if (manifest.name === undefined && manifest.version === undefined) {
          if (dirname(directory) === directory) {
            throw new Error(`Missing bundled dependency identity: ${input}`);
          }
          directory = dirname(directory);
          continue;
        }
        if (typeof manifest.name === "string" && manifest.name.startsWith("@roll-agent/")) {
          break;
        }
        const key = `${manifest.name}@${manifest.version}`;
        if (!notices.has(key)) {
          let license;
          for (const filename of [
            "LICENSE",
            "LICENSE.md",
            "LICENSE.txt",
            "LICENSE-MIT",
            "license",
            "license.md",
            "LICENCE",
            "LICENCE.md",
          ]) {
            try {
              license = await readFile(join(directory, filename), "utf8");
              break;
            } catch (error) {
              if (error.code !== "ENOENT") {
                throw error;
              }
            }
          }
          if (!license) {
            const declaredLicense =
              typeof manifest.license === "string" ? manifest.license : "UNKNOWN";
            license = `Declared license in package.json: ${declaredLicense}\n`;
          }
          notices.set(key, license.trim());
        }
        break;
      } catch (error) {
        if (error.code !== "ENOENT" || dirname(directory) === directory) {
          throw error;
        }
        directory = dirname(directory);
      }
    }
  }
  const header = [
    "THIRD-PARTY SOFTWARE NOTICES",
    "",
    "The bundled Roll runtime serve entrypoint (dist/runtime-serve/) includes",
    "the third-party packages listed below. These notices apply only to those",
    "third-party components and do not state a license for Roll itself.",
    "",
  ].join("\n");
  const body = [...notices]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([pkg, text]) =>
        `-------------------------------------------------------------------------------\n${pkg}\n-------------------------------------------------------------------------------\n\n${text}`,
    )
    .join("\n\n");
  return `${header}\n${body}\n`;
}

async function main() {
  await rm(outdir, { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });

  const result = await build({
    absWorkingDir: coreRoot,
    entryPoints: {
      entry: join(coreRoot, "src/runtime-host/runtime-serve-entry.ts"),
    },
    outdir,
    outExtension: { ".js": ".mjs" },
    chunkNames: "chunks/[name]-[hash]",
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "node22",
    minify: true,
    keepNames: true,
    sourcemap: false,
    legalComments: "none",
    metafile: true,
    external: ["@modelcontextprotocol/sdk/validation/ajv"],
    banner: {
      js: 'import { createRequire as __rollBundleCreateRequire } from "node:module";\nconst require = __rollBundleCreateRequire(import.meta.url);',
    },
    plugins: [mcpClientManagerSplitPlugin, ripgrepResolverPlugin],
  });

  const noticesText = await collectThirdPartyNotices(result.metafile);
  await writeFile(join(outdir, "THIRD_PARTY_NOTICES.txt"), noticesText, "utf8");

  const outputs = Object.entries(result.metafile.outputs)
    .map(([file, meta]) => `${file} (${(meta.bytes / 1024).toFixed(1)} kB)`)
    .join(", ");
  console.log(`  Bundled runtime-serve: ${outputs}`);
}

main().catch((error) => {
  console.error("build-runtime-serve-bundle.mjs failed:", error);
  process.exit(1);
});
