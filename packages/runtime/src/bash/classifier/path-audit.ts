import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import type { PathAuditVerdict } from "./types.ts";

const NO_PATH_ARG_COMMANDS: ReadonlySet<string> = new Set([
  "echo",
  "expr",
  "false",
  "true",
  "id",
  "pwd",
  "seq",
  "tr",
  "uname",
  "whoami",
  "which",
]);

const SAFE_CANDIDATE_PATH_COMMANDS: ReadonlySet<string> = new Set([
  "base64",
  "cat",
  "cd",
  "cut",
  "find",
  "git",
  "grep",
  "head",
  "ls",
  "nl",
  "numfmt",
  "paste",
  "rev",
  "rg",
  "sed",
  "stat",
  "tac",
  "tail",
  "uniq",
  "wc",
]);

const MUTATING_FILE_PATH_COMMANDS: ReadonlySet<string> = new Set([
  "chgrp",
  "chmod",
  "chown",
  "cp",
  "dd",
  "install",
  "ln",
  "mkdir",
  "mv",
  "pushd",
  "rsync",
  "scp",
  "tar",
  "tee",
  "touch",
  "unzip",
  "zip",
]);

const SCRIPT_RUNNER_COMMANDS: ReadonlySet<string> = new Set([
  "bash",
  "node",
  "perl",
  "php",
  "python",
  "python3",
  "ruby",
  "sh",
  "zsh",
]);

const SCRIPT_INLINE_CODE_FLAGS: ReadonlySet<string> = new Set(["-c", "-e", "--eval"]);

const PATTERN_FIRST_COMMANDS: ReadonlySet<string> = new Set(["grep", "rg", "sed"]);

const PATH_VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  curl: ["-o", "--output", "-K", "--config"],
  git: ["-C", "--git-dir", "--work-tree"],
  grep: ["-f", "--file", "--exclude-from"],
  rg: ["-f", "--file", "--ignore-file"],
  tar: ["-f", "--file", "-C", "--directory"],
  wget: ["-O", "--output-document", "-P", "--directory-prefix"],
};

const PATTERN_VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  grep: ["-e", "--regexp", "-f", "--file"],
  rg: ["-e", "--regexp", "-f", "--file"],
};

const NON_PATH_VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  git: ["-m", "--message", "-c"],
};

const SAFE_DEV_REDIRECT_TARGETS: ReadonlySet<string> = new Set(["/dev/null", "NUL", "nul"]);

export function isEscapingPathArg(arg: string): boolean {
  if (
    arg.startsWith("/") ||
    arg.startsWith("~") ||
    arg.startsWith("\\\\") ||
    /^[a-zA-Z]:[\\/]/u.test(arg)
  ) {
    return true;
  }
  return arg.split(/[\\/]/u).includes("..");
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function auditResolvedPath(
  arg: string,
  workdir: string,
  rootWorkdir: string = workdir,
): PathAuditVerdict {
  const syntacticEscape = isEscapingPathArg(arg);
  if (arg.startsWith("~") || arg.startsWith("\\\\")) {
    return "outside-workspace";
  }
  if (workdir.length === 0 || rootWorkdir.length === 0) {
    return syntacticEscape ? "outside-workspace" : "unverified";
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(rootWorkdir);
  } catch {
    return syntacticEscape ? "outside-workspace" : "unverified";
  }

  const target = resolve(workdir, arg);
  let exists = false;
  try {
    lstatSync(target);
    exists = true;
  } catch {
    exists = false;
  }

  if (exists) {
    try {
      const canonicalCandidate = realpathSync(target);
      if (!isWithinRoot(canonicalRoot, canonicalCandidate)) {
        return "outside-workspace";
      }
      return syntacticEscape ? "unverified" : "safe";
    } catch {
      // A broken link is an unresolved filesystem indirection and cannot prove containment.
      return "outside-workspace";
    }
  }

  // Path does not exist yet: walk to the nearest existing ancestor so paths under
  // an escaping symlink directory (e.g. `escape/late-secret.txt`) are rejected as
  // outside-workspace, while ordinary new workspace paths stay unverified.
  let ancestor = dirname(target);
  const suffix: string[] = [basename(target)];
  while (true) {
    try {
      const canonicalAncestor = realpathSync(ancestor);
      const resolvedCandidate = resolve(canonicalAncestor, ...[...suffix].reverse());
      return isWithinRoot(canonicalRoot, resolvedCandidate) ? "unverified" : "outside-workspace";
    } catch {
      try {
        if (lstatSync(ancestor).isSymbolicLink()) {
          return "outside-workspace";
        }
      } catch {
        // Continue walking upward.
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) {
        return syntacticEscape ? "outside-workspace" : "unverified";
      }
      suffix.push(basename(ancestor));
      ancestor = parent;
    }
  }
}

interface FlagValueMatch {
  readonly flag: string;
  readonly value: string;
  readonly consumesNext: boolean;
}

function matchFlagValue(
  arg: string,
  next: string | undefined,
  flags: readonly string[],
  allowClusterPrefix = false,
): FlagValueMatch | undefined {
  for (const flag of flags) {
    if (arg === flag) {
      return next === undefined ? undefined : { flag, value: next, consumesNext: true };
    }
    if (arg.startsWith(`${flag}=`)) {
      return { flag, value: arg.slice(flag.length + 1), consumesNext: false };
    }
    if (flag.length === 2 && arg.startsWith(flag) && arg.length > 2) {
      return { flag, value: arg.slice(2), consumesNext: false };
    }
  }
  if (allowClusterPrefix && arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) {
    const shortFlags = flags
      .filter((flag) => flag.length === 2 && flag.startsWith("-"))
      .map((flag) => ({ flag, ch: flag[1] ?? "" }));
    const cluster = arg.slice(1);
    for (let i = 1; i < cluster.length; i += 1) {
      const ch = cluster[i];
      const matched = shortFlags.find((entry) => entry.ch === ch);
      if (matched !== undefined) {
        if (i === cluster.length - 1) {
          return next === undefined
            ? undefined
            : { flag: matched.flag, value: next, consumesNext: true };
        }
        return { flag: matched.flag, value: cluster.slice(i + 1), consumesNext: false };
      }
    }
  }
  return undefined;
}

function mergeVerdict(current: PathAuditVerdict, next: PathAuditVerdict): PathAuditVerdict {
  if (current === "outside-workspace" || next === "outside-workspace") {
    return "outside-workspace";
  }
  if (current === "unverified" || next === "unverified") {
    return "unverified";
  }
  return "safe";
}

function auditFindPaths(
  argv: readonly string[],
  workdir: string,
  rootWorkdir: string,
): PathAuditVerdict {
  let verdict: PathAuditVerdict = "safe";
  let sawPath = false;
  for (const arg of argv.slice(1)) {
    if (arg === "--") {
      // A dash-prefixed filename after `--` is ambiguous with find's expression language.
      verdict = mergeVerdict(verdict, "unverified");
      continue;
    }
    if (!sawPath && (arg === "-H" || arg === "-L" || arg === "-P")) {
      continue;
    }
    if (arg.startsWith("-") || arg === "!" || arg === "(") {
      break;
    }
    sawPath = true;
    const step = auditResolvedPath(arg, workdir, rootWorkdir);
    if (step === "outside-workspace") {
      return "outside-workspace";
    }
    verdict = mergeVerdict(verdict, step);
  }
  return verdict;
}

function auditDdArgs(
  argv: readonly string[],
  workdir: string,
  rootWorkdir: string,
): PathAuditVerdict {
  for (const arg of argv.slice(1)) {
    if (arg.startsWith("if=") || arg.startsWith("of=")) {
      const target = arg.slice(3);
      if (!SAFE_DEV_REDIRECT_TARGETS.has(target)) {
        const step = auditResolvedPath(target, workdir, rootWorkdir);
        if (step === "outside-workspace") {
          return "outside-workspace";
        }
      }
    }
  }
  return "unverified";
}

function auditScriptRunnerArgs(
  argv: readonly string[],
  workdir: string,
  rootWorkdir: string,
): PathAuditVerdict {
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (SCRIPT_INLINE_CODE_FLAGS.has(arg)) {
      return "unverified";
    }
    if (arg === "--") {
      const scriptArg = argv[i + 1];
      if (
        scriptArg !== undefined &&
        auditResolvedPath(scriptArg, workdir, rootWorkdir) === "outside-workspace"
      ) {
        return "outside-workspace";
      }
      return "unverified";
    }
    if (arg.startsWith("-")) {
      continue;
    }
    if (auditResolvedPath(arg, workdir, rootWorkdir) === "outside-workspace") {
      return "outside-workspace";
    }
    return "unverified";
  }
  return "unverified";
}

function auditFlagOnlyPathCommand(
  key: string,
  argv: readonly string[],
  workdir: string,
  rootWorkdir: string,
): PathAuditVerdict {
  const pathValueFlags = PATH_VALUE_FLAGS[key] ?? [];
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined || arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const pathValue = matchFlagValue(arg, argv[i + 1], pathValueFlags);
    if (pathValue !== undefined) {
      const target = pathValue.value.startsWith("@") ? pathValue.value.slice(1) : pathValue.value;
      if (
        !SAFE_DEV_REDIRECT_TARGETS.has(target) &&
        auditResolvedPath(target, workdir, rootWorkdir) === "outside-workspace"
      ) {
        return "outside-workspace";
      }
      if (pathValue.consumesNext) {
        i += 1;
      }
    }
  }
  return "unverified";
}

export function auditPathArgs(
  key: string,
  argv: readonly string[],
  workdir: string,
  rootWorkdir: string = workdir,
): PathAuditVerdict {
  if (NO_PATH_ARG_COMMANDS.has(key)) {
    return "safe";
  }
  if (key === "cd") {
    if (argv.length <= 1 || argv[1] === "-") {
      return "outside-workspace";
    }
  }
  if (key === "find") {
    return auditFindPaths(argv, workdir, rootWorkdir);
  }
  if (key === "dd") {
    return auditDdArgs(argv, workdir, rootWorkdir);
  }
  if (SCRIPT_RUNNER_COMMANDS.has(key)) {
    return auditScriptRunnerArgs(argv, workdir, rootWorkdir);
  }
  if (key === "curl" || key === "wget") {
    return auditFlagOnlyPathCommand(key, argv, workdir, rootWorkdir);
  }
  if (!SAFE_CANDIDATE_PATH_COMMANDS.has(key) && !MUTATING_FILE_PATH_COMMANDS.has(key)) {
    return "unverified";
  }

  const pathValueFlags = PATH_VALUE_FLAGS[key] ?? [];
  const patternValueFlags = PATTERN_VALUE_FLAGS[key] ?? [];
  const nonPathValueFlags = NON_PATH_VALUE_FLAGS[key] ?? [];
  const allowClusterPrefix = key === "grep" || key === "rg";
  let patternSkipped = !PATTERN_FIRST_COMMANDS.has(key);
  let optionsEnded = false;
  let verdict: PathAuditVerdict = "safe";

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      return "unverified";
    }

    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      continue;
    }

    if (!optionsEnded && arg.startsWith("-")) {
      if (key === "cd" && arg === "-") {
        return "outside-workspace";
      }
      const next = argv[index + 1];
      const nonPathValue = matchFlagValue(arg, next, nonPathValueFlags);
      if (nonPathValue !== undefined) {
        if (nonPathValue.consumesNext) {
          index += 1;
        }
        continue;
      }

      const pathValue = matchFlagValue(arg, next, pathValueFlags, allowClusterPrefix);
      if (pathValue !== undefined) {
        const step = auditResolvedPath(pathValue.value, workdir, rootWorkdir);
        if (step === "outside-workspace") {
          return "outside-workspace";
        }
        verdict = mergeVerdict(verdict, step);
        if (patternValueFlags.includes(pathValue.flag)) {
          patternSkipped = true;
        }
        if (pathValue.consumesNext) {
          index += 1;
        }
        continue;
      }

      const patternValue = matchFlagValue(arg, next, patternValueFlags, allowClusterPrefix);
      if (patternValue !== undefined) {
        patternSkipped = true;
        if (patternValue.consumesNext) {
          index += 1;
        }
      }
      continue;
    }

    if (!patternSkipped) {
      patternSkipped = true;
      continue;
    }
    const step = auditResolvedPath(arg, workdir, rootWorkdir);
    if (step === "outside-workspace") {
      return "outside-workspace";
    }
    verdict = mergeVerdict(verdict, step);
  }
  return verdict;
}

export function containsEscapingRedirection(
  script: string,
  workdir: string,
  rootWorkdir: string = workdir,
): boolean {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i];
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"' && i + 1 < script.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch !== ">" && ch !== "<") {
      continue;
    }
    // Skip `>>`, `<<`, `<<<`, `>&`, `<&`
    if (ch === "<" && script[i + 1] === "<") {
      i += script[i + 2] === "<" ? 2 : 1;
      continue;
    }
    let cursor = i + 1;
    if (ch === ">" && (script[cursor] === ">" || script[cursor] === "|")) {
      cursor += 1;
    }
    if (script[cursor] === "&") {
      // Descriptor duplication like `2>&1` or `&> file`
      const afterAmp = script[cursor + 1];
      if (afterAmp !== undefined && /[0-9-]/u.test(afterAmp)) {
        i = cursor + 1;
        continue;
      }
      cursor += 1;
    }
    while (cursor < script.length && (script[cursor] === " " || script[cursor] === "\t")) {
      cursor += 1;
    }
    let target = "";
    let targetQuote: "'" | '"' | undefined;
    while (cursor < script.length) {
      const c = script[cursor];
      if (c === undefined) break;
      if (targetQuote !== undefined) {
        if (c === targetQuote) {
          targetQuote = undefined;
        } else {
          target += c;
        }
        cursor += 1;
        continue;
      }
      if (c === "'" || c === '"') {
        targetQuote = c;
        cursor += 1;
        continue;
      }
      if (/[\s;|&><()]/u.test(c)) {
        break;
      }
      target += c;
      cursor += 1;
    }
    if (
      target.length > 0 &&
      !SAFE_DEV_REDIRECT_TARGETS.has(target) &&
      auditResolvedPath(target, workdir, rootWorkdir) === "outside-workspace"
    ) {
      return true;
    }
    i = cursor - 1;
  }
  return false;
}
