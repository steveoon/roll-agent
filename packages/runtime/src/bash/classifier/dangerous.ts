import { executableLookupKey } from "./lookup-key.ts";

const DIRECT_DELETE_OR_DESTROY_COMMANDS: ReadonlySet<string> = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "fdisk",
  "remove-item",
  "del",
  "erase",
  "rd",
  "ri",
  "clear-content",
  "clear-recyclebin",
  "format-volume",
]);

const SHELL_INTERPRETERS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "pwsh",
  "powershell",
]);

const SUDO_OPTIONS_WITH_ARG: ReadonlySet<string> = new Set([
  "-u",
  "-g",
  "-C",
  "-D",
  "-R",
  "-T",
  "-h",
  "-p",
  "-r",
  "-t",
]);

const XARGS_OPTIONS_WITH_ARG: ReadonlySet<string> = new Set([
  "-a",
  "-d",
  "-E",
  "-I",
  "-L",
  "-l",
  "-n",
  "-P",
  "-s",
]);

const MAX_INLINE_SHELL_DEPTH = 3;

function stripLeadingEnvAssignments(argv: readonly string[]): readonly string[] {
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (token === undefined || !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
      break;
    }
    index += 1;
  }
  return argv.slice(index);
}

function unwrapSudo(argv: readonly string[]): readonly string[] {
  let index = 1;
  while (index < argv.length) {
    const token = argv[index];
    if (token === undefined) break;
    if (token === "--") {
      return argv.slice(index + 1);
    }
    if (!token.startsWith("-") || token === "-") {
      return argv.slice(index);
    }
    index += SUDO_OPTIONS_WITH_ARG.has(token) ? 2 : 1;
  }
  return [];
}

function unwrapEnv(argv: readonly string[]): readonly string[] {
  let index = 1;
  while (index < argv.length) {
    const token = argv[index];
    if (token === undefined) break;
    if (token === "--") {
      return stripLeadingEnvAssignments(argv.slice(index + 1));
    }
    if (token === "-u" || token === "--unset" || token === "-C" || token === "--chdir") {
      index += 2;
      continue;
    }
    if (token.startsWith("-")) {
      index += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
      index += 1;
      continue;
    }
    return argv.slice(index);
  }
  return [];
}

function unwrapXargs(argv: readonly string[]): readonly string[] {
  let index = 1;
  while (index < argv.length) {
    const token = argv[index];
    if (token === undefined) break;
    if (token === "--") {
      return argv.slice(index + 1);
    }
    if (!token.startsWith("-") || token === "-") {
      return argv.slice(index);
    }
    index += XARGS_OPTIONS_WITH_ARG.has(token) ? 2 : 1;
  }
  return [];
}

function extractInlineShellScript(key: string, argv: readonly string[]): string | undefined {
  if (key === "pwsh" || key === "powershell") {
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i]?.toLowerCase();
      if (token === "-c" || token === "-command") {
        return argv[i + 1];
      }
    }
    return undefined;
  }
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined || token === "--") {
      return undefined;
    }
    if (!token.startsWith("-") || token === "-") {
      return undefined;
    }
    if (token === "-c" || /^-[A-Za-z]*c$/u.test(token)) {
      return argv[i + 1];
    }
  }
  return undefined;
}

function isDangerousGit(argv: readonly string[]): boolean {
  let subIndex = 1;
  while (subIndex < argv.length) {
    const token = argv[subIndex];
    if (token === undefined) return false;
    if (token === "-C" || token === "-c" || token === "--git-dir" || token === "--work-tree") {
      subIndex += 2;
      continue;
    }
    if (token.startsWith("-")) {
      subIndex += 1;
      continue;
    }
    break;
  }
  const subcommand = argv[subIndex];
  const rest = argv.slice(subIndex + 1);
  if (subcommand === "reset") {
    return rest.includes("--hard");
  }
  if (subcommand === "clean") {
    return rest.some((arg) => arg === "--force" || /^-[A-Za-z]*f/u.test(arg));
  }
  if (subcommand === "push") {
    return rest.some(
      (arg) =>
        arg === "--force" ||
        arg === "-f" ||
        arg === "--force-with-lease" ||
        arg.startsWith("--force-with-lease="),
    );
  }
  if (subcommand === "branch") {
    return rest.includes("-D");
  }
  return false;
}

function isDangerousFind(argv: readonly string[], platform: NodeJS.Platform): boolean {
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-delete") {
      return true;
    }
    if (token === "-exec" || token === "-execdir") {
      const target = argv[i + 1];
      if (target !== undefined) {
        const innerKey = executableLookupKey(target, platform);
        if (DIRECT_DELETE_OR_DESTROY_COMMANDS.has(innerKey)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function isPipeSinkShellInterpreter(
  argv: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  const stripped = stripLeadingEnvAssignments(argv);
  const argv0 = stripped[0];
  if (argv0 === undefined) {
    return false;
  }
  const key = executableLookupKey(argv0, platform);
  if (key === "sudo") {
    return isPipeSinkShellInterpreter(unwrapSudo(stripped), platform);
  }
  if (key === "env") {
    return isPipeSinkShellInterpreter(unwrapEnv(stripped), platform);
  }
  if (!SHELL_INTERPRETERS.has(key)) {
    return false;
  }
  if (extractInlineShellScript(key, stripped) !== undefined) {
    return false;
  }
  // `curl ... | sh`, `curl ... | bash -s -- arg`, `iwr ... | pwsh -`
  return stripped.slice(1).every((arg) => arg === "-" || arg.startsWith("-") || arg === "--");
}

export function isDangerous(
  argv: readonly string[],
  platform: NodeJS.Platform,
  depth = 0,
): boolean {
  const stripped = stripLeadingEnvAssignments(argv);
  const argv0 = stripped[0];
  if (argv0 === undefined) {
    return false;
  }
  const key = executableLookupKey(argv0, platform);
  if (DIRECT_DELETE_OR_DESTROY_COMMANDS.has(key) || key.startsWith("mkfs.")) {
    return true;
  }
  if (key === "mkfs") {
    return true;
  }
  if (key === "dd") {
    return stripped.slice(1).some((arg) => arg.startsWith("of="));
  }
  if (key === "diskutil") {
    return stripped
      .slice(1)
      .some((arg) => /^(?:erase|partition)/iu.test(arg) || /^delete/iu.test(arg));
  }
  if (key === "git") {
    return isDangerousGit(stripped);
  }
  if (key === "find") {
    return isDangerousFind(stripped, platform);
  }
  if (key === "sudo") {
    return isDangerous(unwrapSudo(stripped), platform, depth);
  }
  if (key === "env") {
    return isDangerous(unwrapEnv(stripped), platform, depth);
  }
  if (key === "xargs") {
    return isDangerous(unwrapXargs(stripped), platform, depth);
  }
  if (key === "command") {
    if (stripped.includes("-v") || stripped.includes("-V")) {
      return false;
    }
    const next = stripped.slice(1).filter((arg) => arg !== "-p" && arg !== "--");
    return isDangerous(next, platform, depth);
  }
  if (key === "nohup") {
    return isDangerous(stripped.slice(1), platform, depth);
  }
  if (key === "nice") {
    const rest =
      stripped[1] === "-n"
        ? stripped.slice(3)
        : stripped.slice(1).filter((a) => !a.startsWith("-"));
    return isDangerous(rest, platform, depth);
  }
  if (SHELL_INTERPRETERS.has(key) && depth < MAX_INLINE_SHELL_DEPTH) {
    const inline = extractInlineShellScript(key, stripped);
    if (inline !== undefined) {
      return containsDangerousCommand(inline, platform, depth + 1);
    }
  }
  return false;
}

interface CoarseSegment {
  readonly words: readonly string[];
  readonly precededByPipe: boolean;
}

function splitCoarseSegments(script: string): readonly CoarseSegment[] {
  const segments: CoarseSegment[] = [];
  let words: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let precededByPipe = false;

  const flushWord = (): void => {
    if (current.length > 0) {
      words.push(current);
      current = "";
    }
  };
  const flushSegment = (nextPipe: boolean): void => {
    flushWord();
    if (words.length > 0) {
      segments.push({ words, precededByPipe });
      words = [];
    }
    precededByPipe = nextPipe;
  };

  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i];
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"' && i + 1 < script.length) {
        current += script[i + 1] ?? "";
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
        continue;
      }
      current += ch ?? "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === " " || ch === "\t") {
      flushWord();
      continue;
    }
    if (ch === "|") {
      if (script[i + 1] === "|") {
        flushSegment(false);
        i += 1;
      } else {
        flushSegment(true);
      }
      continue;
    }
    if (
      ch === ";" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "&" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === "`"
    ) {
      flushSegment(false);
      continue;
    }
    if (ch === "$" && script[i + 1] === "(") {
      flushSegment(false);
      i += 1;
      continue;
    }
    current += ch ?? "";
  }
  flushSegment(false);
  return segments;
}

export function containsDangerousCommand(
  script: string,
  platform: NodeJS.Platform,
  depth = 0,
): boolean {
  for (const segment of splitCoarseSegments(script)) {
    if (segment.precededByPipe && isPipeSinkShellInterpreter(segment.words, platform)) {
      return true;
    }
    if (isDangerous(segment.words, platform, depth)) {
      return true;
    }
  }
  return false;
}
