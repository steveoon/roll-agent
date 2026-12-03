import { resolve } from "node:path";
import type { CommandClassification } from "../../types/command-classification.ts";
import { auditFlags, FLAG_AUDITORS } from "./flag-audit.ts";
import { auditGit } from "./git-audit.ts";
import { auditPathArgs, auditResolvedPath, containsEscapingRedirection } from "./path-audit.ts";
import { containsDangerousCommand, isDangerous, isPipeSinkShellInterpreter } from "./dangerous.ts";
import { executableLookupKey } from "./lookup-key.ts";
import { isSafeExecutable, isTrustedExecutable } from "./safe-list.ts";
import { tokenizeScript } from "./tokenize.ts";

const DANGEROUS_METACHARS = ["$", "`", ">", "<", "(", ")", "{", "}", "\\"] as const;

export function containsDangerousMetachar(script: string): boolean {
  for (const ch of DANGEROUS_METACHARS) {
    if (script.includes(ch)) {
      return true;
    }
  }
  return script.replace(/&&/g, "").includes("&");
}

export function containsUnquotedGlob(script: string): boolean {
  let quote: "'" | '"' | undefined;
  for (const ch of script) {
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "*" || ch === "?" || ch === "[") {
      return true;
    }
  }
  return false;
}

function classifySegment(
  argv: readonly string[],
  platform: NodeJS.Platform,
  workdir: string,
  rootWorkdir: string,
): CommandClassification {
  const argv0 = argv[0];
  if (argv0 === undefined) {
    return "unknown";
  }
  if (isDangerous(argv, platform)) {
    return "dangerous";
  }
  const bareName = argv0.split(/[\\/]/u).pop() ?? argv0;
  const key = executableLookupKey(bareName, platform);
  const pathVerdict = auditPathArgs(key, argv, workdir, rootWorkdir);
  if (pathVerdict === "outside-workspace") {
    return "workspace-escape";
  }
  if (argv0.includes("/") || argv0.includes("\\")) {
    return "unknown";
  }
  if (!isTrustedExecutable(key, platform) || pathVerdict !== "safe") {
    return "unknown";
  }
  if (key === "git") {
    return auditGit(argv, workdir) === "safe" ? "known-safe" : "unknown";
  }
  if (Object.hasOwn(FLAG_AUDITORS, key)) {
    return auditFlags(key, argv) === "safe" ? "known-safe" : "unknown";
  }
  if (isSafeExecutable(key, platform)) {
    return "known-safe";
  }
  return "unknown";
}

function resolveNextCdWorkdir(
  argv: readonly string[],
  platform: NodeJS.Platform,
  currentWorkdir: string | undefined,
  rootWorkdir: string,
): string | undefined {
  const argv0 = argv[0];
  if (argv0 === undefined || executableLookupKey(argv0, platform) !== "cd") {
    return currentWorkdir;
  }
  if (currentWorkdir === undefined || currentWorkdir.length === 0 || rootWorkdir.length === 0) {
    return undefined;
  }
  const target = argv[1];
  if (target === undefined || argv.length > 2) {
    return undefined;
  }
  return auditResolvedPath(target, currentWorkdir, rootWorkdir) === "safe"
    ? resolve(currentWorkdir, target)
    : undefined;
}

function sanitizeShellSyntaxForEscapeFallback(script: string): string {
  return script
    .replace(/[0-9]*>&[0-9-]+/gu, " ")
    .replace(/&>>?\s*[^\s;|&><()]+/gu, " ")
    .replace(/[0-9]*>>?\s*[^\s;|&><()]+/gu, " ")
    .replace(/[0-9]*<\s*[^\s;|&><()]+/gu, " ")
    .replace(/(?<!&)&(?!&)/gu, " ; ");
}

export function classifyScript(
  script: string,
  platform: NodeJS.Platform,
  workdir = "",
): CommandClassification {
  const hasUnsafeSyntax = containsDangerousMetachar(script) || containsUnquotedGlob(script);
  const escapingRedirection = containsEscapingRedirection(script, workdir, workdir);
  const lexemes = tokenizeScript(script);
  if (lexemes === null) {
    if (containsDangerousCommand(script, platform)) {
      return "dangerous";
    }
    if (escapingRedirection) {
      return "workspace-escape";
    }
    const sanitized = sanitizeShellSyntaxForEscapeFallback(script);
    if (sanitized !== script && tokenizeScript(sanitized) !== null) {
      const fallback = classifyScript(sanitized, platform, workdir);
      if (fallback === "dangerous" || fallback === "workspace-escape") {
        return fallback;
      }
    }
    return "unknown";
  }

  const segments: string[][] = [];
  const separators: string[] = [];
  let current: string[] = [];
  for (const lexeme of lexemes) {
    if (lexeme.kind === "op") {
      segments.push(current);
      separators.push(lexeme.value);
      current = [];
    } else {
      current.push(lexeme.value);
    }
  }
  segments.push(current);

  const lastSegment = segments[segments.length - 1];
  if (
    lastSegment !== undefined &&
    lastSegment.length === 0 &&
    separators[separators.length - 1] === ";"
  ) {
    segments.pop();
  }

  if (segments.length === 0 || segments.some((segment) => segment.length === 0)) {
    if (containsDangerousCommand(script, platform)) {
      return "dangerous";
    }
    return escapingRedirection ? "workspace-escape" : "unknown";
  }

  let allSafe = !hasUnsafeSyntax;
  let sawWorkspaceEscape = escapingRedirection;
  let effectiveWorkdir: string | undefined = workdir;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === undefined) continue;
    if (i > 0 && separators[i - 1] === "|" && isPipeSinkShellInterpreter(segment, platform)) {
      return "dangerous";
    }
    const verdict = classifySegment(segment, platform, effectiveWorkdir ?? "", workdir);
    if (verdict === "dangerous") {
      return "dangerous";
    }
    if (verdict === "workspace-escape") {
      sawWorkspaceEscape = true;
      allSafe = false;
    } else if (verdict !== "known-safe") {
      allSafe = false;
    }
    effectiveWorkdir = resolveNextCdWorkdir(segment, platform, effectiveWorkdir, workdir);
  }

  if (hasUnsafeSyntax && containsDangerousCommand(script, platform)) {
    return "dangerous";
  }
  if (sawWorkspaceEscape) {
    return "workspace-escape";
  }
  if (hasUnsafeSyntax && (script.includes(">") || script.includes("<"))) {
    const sanitized = sanitizeShellSyntaxForEscapeFallback(script);
    if (
      sanitized !== script &&
      classifyScript(sanitized, platform, workdir) === "workspace-escape"
    ) {
      return "workspace-escape";
    }
  }
  return allSafe ? "known-safe" : "unknown";
}
