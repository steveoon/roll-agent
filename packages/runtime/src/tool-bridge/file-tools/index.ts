import type { ToolSet } from "ai";
import type { ToolPolicyFileWriteBaseline } from "../../types/policy.ts";
import type { ToolRegistry } from "../naming.ts";
import type { ToolBridgeContext } from "../build-tools.ts";
import {
  TOOL_OUTCOME_KINDS,
  failedToolResult,
  type NormalizedToolResult,
} from "../normalize-result.ts";
import { FileStateTracker } from "./file-state-tracker.ts";
import { loadTextFile, resolveFilePath, revalidateFilePathAdmission } from "./file-io.ts";
import { fileWriteVersionGuard } from "./file-write-state.ts";
import { resolveFileToolsSettings, type SessionFileToolsSettings } from "./settings.ts";
import { buildReadFileTool } from "./read-file-tool.ts";
import { buildListDirTool } from "./list-dir-tool.ts";
import { buildEditFileTool } from "./edit-file-tool.ts";
import { buildWriteFileTool } from "./write-file-tool.ts";
import { buildGrepTool } from "./grep-tool.ts";
import { buildGlobTool } from "./glob-tool.ts";
import { buildVerifyFileTool } from "./verify-file-tool.ts";

export type { SessionFileToolsSettings } from "./settings.ts";
export { READ_FILE_TOOL_NAME } from "./read-file-tool.ts";
export { LIST_DIR_TOOL_NAME } from "./list-dir-tool.ts";
export { EDIT_FILE_TOOL_NAME } from "./edit-file-tool.ts";
export { WRITE_FILE_TOOL_NAME } from "./write-file-tool.ts";
export { GREP_TOOL_NAME } from "./grep-tool.ts";
export { GLOB_TOOL_NAME } from "./glob-tool.ts";
export { VERIFY_FILE_TOOL_NAME } from "./verify-file-tool.ts";

export type ApprovedFileWritePreparation =
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly result: NormalizedToolResult };

export interface BuiltFileToolset {
  readonly readTools: ToolSet;
  readonly editTools: ToolSet;
  readonly verifyTools: ToolSet;
  /**
   * Verifies a previously captured approval-time file baseline before replaying an offline
   * approved `edit_file` / `write_file`. Seeds `FileStateTracker` only when current raw bytes
   * and path containment still match the approved baseline exactly.
   */
  readonly prepareApprovedFileWrite: (
    filePath: string,
    baseline: ToolPolicyFileWriteBaseline,
  ) => ApprovedFileWritePreparation;
}

export function buildFileToolset(
  settings: SessionFileToolsSettings,
  registry: ToolRegistry,
  ctx: ToolBridgeContext,
): BuiltFileToolset {
  const resolved = resolveFileToolsSettings(settings);
  const tracker = new FileStateTracker();
  const approvedBaselines = new Map<string, ToolPolicyFileWriteBaseline>();
  const resolveApprovedBaseline = (resolvedPath: string): ToolPolicyFileWriteBaseline | undefined =>
    approvedBaselines.get(resolvedPath);
  return {
    readTools: {
      ...buildReadFileTool(resolved, tracker, registry, ctx),
      ...buildListDirTool(resolved, registry, ctx),
      ...buildGrepTool(resolved, registry, ctx),
      ...buildGlobTool(resolved, registry, ctx),
    },
    editTools: {
      ...buildEditFileTool(resolved, tracker, registry, ctx, resolveApprovedBaseline),
      ...buildWriteFileTool(resolved, tracker, registry, ctx, resolveApprovedBaseline),
    },
    verifyTools: {
      ...buildVerifyFileTool(resolved, registry, ctx),
    },
    prepareApprovedFileWrite(
      filePath: string,
      baseline: ToolPolicyFileWriteBaseline,
    ): ApprovedFileWritePreparation {
      const admissionDrift = revalidateFilePathAdmission(resolved.workdir, filePath, baseline);
      if (admissionDrift !== undefined) {
        return { ok: false, result: admissionDrift };
      }
      const target = resolveFilePath(resolved.workdir, filePath);
      const loaded = loadTextFile(target, { maxFileBytes: resolved.maxFileBytes });
      if (!loaded.ok && loaded.code !== "not-found") {
        return {
          ok: false,
          result: failedToolResult(TOOL_OUTCOME_KINDS.invalidInput, loaded.message),
        };
      }
      const actualDigest = loaded.ok ? loaded.digest : null;
      const versionDrift = fileWriteVersionGuard(target, baseline.baselineDigest, actualDigest);
      if (versionDrift !== undefined) {
        return { ok: false, result: versionDrift };
      }
      if (loaded.ok) {
        tracker.recordKnownContent(loaded.key, loaded.content);
      }
      approvedBaselines.set(target, baseline);
      return {
        ok: true,
        release() {
          if (approvedBaselines.get(target) === baseline) {
            approvedBaselines.delete(target);
          }
        },
      };
    },
  };
}
