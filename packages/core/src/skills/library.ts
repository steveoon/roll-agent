import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import matter from "gray-matter";
import { startPerfSpan } from "@roll-agent/runtime/perf-trace";
import type { RegisteredAgent } from "../types/agent.ts";
import { collectReferencedSkillPaths, readReferencedSkillDocument } from "./documents.ts";

import type {
  SkillSource,
  SkillSummary,
  SkillLibrary,
  LoadedSkill,
  LoadedSkillReference,
} from "@roll-agent/runtime/skills";
export { SKILL_SOURCES, SKILL_TOOL_ID } from "@roll-agent/runtime/skills";
export type {
  SkillSource,
  SkillSummary,
  LoadedSkill,
  LoadedSkillReference,
  SkillLibrary,
} from "@roll-agent/runtime/skills";

export interface CreateSkillLibraryOptions {
  readonly agents?: readonly RegisteredAgent[];
  readonly extraDirs?: readonly string[];
  readonly cwd?: string;
  readonly home?: string;
  readonly onIssue?: (message: string) => void;
}

interface SkillEntry {
  readonly summary: SkillSummary;
  readonly skillPath?: string;
  readonly fallbackContent?: string;
}

interface CachedSkillIndex {
  readonly byName: ReadonlyMap<string, SkillEntry>;
  readonly issues: readonly string[];
}

const MAX_SKILL_INDEX_CACHE_ENTRIES = 16;
const skillIndexCache = new Map<string, CachedSkillIndex>();

function statFingerprint(filePath: string): string {
  try {
    const stat = statSync(filePath, { bigint: true });
    return `${String(stat.dev)}:${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeNs)}:${String(stat.mode)}`;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? String(error.code) : "err";
    return `err:${code}`;
  }
}

function directoryFingerprint(dir: string, source: SkillSource): string {
  if (!isDirectory(dir)) {
    return `${source}:${dir}:missing`;
  }
  const directSkill = join(dir, SKILL_FILE_NAME);
  if (existsSync(directSkill)) {
    return `${source}:${dir}:direct:${statFingerprint(directSkill)}`;
  }
  let children: string[];
  try {
    children = readdirSync(dir).sort();
  } catch {
    return `${source}:${dir}:unreadable`;
  }
  const parts: string[] = [];
  for (const child of children) {
    const childDir = join(dir, child);
    if (!isDirectory(childDir)) {
      continue;
    }
    const skillPath = join(childDir, SKILL_FILE_NAME);
    if (!existsSync(skillPath)) {
      continue;
    }
    parts.push(`${child}=${statFingerprint(skillPath)}`);
  }
  return `${source}:${dir}:${parts.join("|")}`;
}

function buildSkillLibraryFingerprint(
  agents: readonly RegisteredAgent[],
  projectDir: string | undefined,
  userDir: string,
  extraDirs: readonly string[],
): string {
  const agentParts = agents.map((agent) => {
    const skillPath = resolveAgentSkillPath(agent);
    return [
      agent.skill.name,
      agent.skill.description,
      agent.installPath,
      agent.skillBody ?? "",
      skillPath === undefined ? "none" : `${skillPath}:${statFingerprint(skillPath)}`,
    ];
  });
  const dirParts = [
    projectDir === undefined ? "project:none" : directoryFingerprint(projectDir, "project"),
    directoryFingerprint(userDir, "user"),
    ...extraDirs.map((dir) => directoryFingerprint(dir, "config")),
  ];
  return JSON.stringify([agentParts, dirParts]);
}

export const SKILL_FILE_NAME = "SKILL.md";

export function getAgentSkillPath(agent: RegisteredAgent): string {
  return resolve(agent.installPath, SKILL_FILE_NAME);
}

export function resolveAgentSkillPath(agent: RegisteredAgent): string | undefined {
  const skillPath = getAgentSkillPath(agent);
  return existsSync(skillPath) ? skillPath : undefined;
}

export function findProjectSkillsDir(cwd: string): string | undefined {
  let dir = resolve(cwd);
  while (true) {
    const candidate = join(dir, ".agents", "skills");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function parseSkillFile(
  skillPath: string,
  fallbackName: string,
  source: SkillSource,
  onIssue: ((message: string) => void) | undefined,
): SkillEntry | undefined {
  let raw: string;
  try {
    raw = readFileSync(skillPath, "utf-8");
  } catch (error) {
    onIssue?.(`无法读取 ${skillPath}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  let data: Record<string, unknown>;
  try {
    // Pass an explicit options object to bypass gray-matter's unbounded global string cache
    // (which also caches empty data when a prior parse threw on malformed YAML).
    data = matter(raw, {}).data as Record<string, unknown>;
  } catch (error) {
    onIssue?.(
      `SKILL.md frontmatter 解析失败 ${skillPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
  const name =
    typeof data["name"] === "string" && data["name"].length > 0 ? data["name"] : fallbackName;
  const description = typeof data["description"] === "string" ? data["description"].trim() : "";
  return {
    summary: { name, description, source },
    skillPath,
  };
}

function collectDirectorySkills(
  dir: string,
  source: SkillSource,
  onIssue: ((message: string) => void) | undefined,
): SkillEntry[] {
  if (!isDirectory(dir)) {
    return [];
  }
  const directSkill = join(dir, SKILL_FILE_NAME);
  if (existsSync(directSkill)) {
    const entry = parseSkillFile(directSkill, basename(dir), source, onIssue);
    return entry ? [entry] : [];
  }
  const entries: SkillEntry[] = [];
  let children: string[];
  try {
    children = readdirSync(dir);
  } catch {
    return [];
  }
  for (const child of children.sort()) {
    const childDir = join(dir, child);
    if (!isDirectory(childDir)) {
      continue;
    }
    const skillPath = join(childDir, SKILL_FILE_NAME);
    if (!existsSync(skillPath)) {
      continue;
    }
    const entry = parseSkillFile(skillPath, child, source, onIssue);
    if (entry) {
      entries.push(entry);
    }
  }
  return entries;
}

function collectAgentSkills(agents: readonly RegisteredAgent[]): SkillEntry[] {
  return agents.map((agent) => {
    const skillPath = resolveAgentSkillPath(agent);
    const body = agent.skillBody?.trim();
    return {
      summary: {
        name: agent.skill.name,
        description: agent.skill.description,
        source: "agent" as const,
      },
      ...(skillPath !== undefined ? { skillPath } : {}),
      ...(body && body.length > 0 ? { fallbackContent: body } : {}),
    };
  });
}

export function createSkillLibrary(options: CreateSkillLibraryOptions = {}): SkillLibrary {
  const span = startPerfSpan("skills.createLibrary");
  const onIssue = options.onIssue;
  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? homedir();
  const agents = options.agents ?? [];
  const extraDirs = options.extraDirs ?? [];
  const projectDir = findProjectSkillsDir(cwd);
  const userDir = join(home, ".agents", "skills");

  const fingerprint = buildSkillLibraryFingerprint(agents, projectDir, userDir, extraDirs);
  let cached = skillIndexCache.get(fingerprint);
  const hit = cached !== undefined;
  if (cached !== undefined) {
    // Refresh insertion order for simple LRU behavior.
    skillIndexCache.delete(fingerprint);
    skillIndexCache.set(fingerprint, cached);
    for (const issue of cached.issues) {
      onIssue?.(issue);
    }
  } else {
    const recordedIssues: string[] = [];
    const recordIssue = (message: string): void => {
      recordedIssues.push(message);
      onIssue?.(message);
    };
    const candidates: SkillEntry[] = [...collectAgentSkills(agents)];
    if (projectDir !== undefined) {
      candidates.push(...collectDirectorySkills(projectDir, "project", recordIssue));
    }
    candidates.push(...collectDirectorySkills(userDir, "user", recordIssue));
    for (const extraDir of extraDirs) {
      candidates.push(...collectDirectorySkills(extraDir, "config", recordIssue));
    }

    const byName = new Map<string, SkillEntry>();
    const seenPaths = new Set<string>();
    for (const entry of candidates) {
      const realPath = entry.skillPath !== undefined ? safeRealpath(entry.skillPath) : undefined;
      if (realPath !== undefined && seenPaths.has(realPath)) {
        continue;
      }
      if (byName.has(entry.summary.name)) {
        recordIssue(
          `skill "${entry.summary.name}" 重名，保留 ${byName.get(entry.summary.name)?.summary.source} 来源，跳过 ${entry.summary.source} 来源`,
        );
        continue;
      }
      byName.set(entry.summary.name, entry);
      if (realPath !== undefined) {
        seenPaths.add(realPath);
      }
    }
    cached = { byName, issues: recordedIssues };
    if (skillIndexCache.size >= MAX_SKILL_INDEX_CACHE_ENTRIES) {
      const oldestKey = skillIndexCache.keys().next().value;
      if (oldestKey !== undefined) {
        skillIndexCache.delete(oldestKey);
      }
    }
    skillIndexCache.set(fingerprint, cached);
  }
  const byName = cached.byName;
  span.end({ cached: hit, skillCount: byName.size });

  const loadEntry = (name: string): LoadedSkill | undefined => {
    const entry = byName.get(name);
    if (!entry) {
      return undefined;
    }
    if (entry.skillPath !== undefined) {
      let content: string;
      try {
        content = readFileSync(entry.skillPath, "utf-8");
      } catch (error) {
        onIssue?.(
          `无法读取 ${entry.skillPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      }
      return {
        summary: entry.summary,
        content,
        referencePaths: collectReferencedSkillPaths(content),
        skillRoot: dirname(safeRealpath(entry.skillPath) ?? resolve(entry.skillPath)),
      };
    }
    if (entry.fallbackContent !== undefined) {
      return { summary: entry.summary, content: entry.fallbackContent, referencePaths: [] };
    }
    return { summary: entry.summary, content: entry.summary.description, referencePaths: [] };
  };

  const loadReferenceDocument = (
    name: string,
    referencePath: string,
  ): LoadedSkillReference | undefined => {
    const entry = byName.get(name);
    if (!entry || entry.skillPath === undefined) {
      return undefined;
    }
    const reference = readReferencedSkillDocument(entry.skillPath, referencePath);
    if (reference === undefined) {
      return undefined;
    }
    return {
      content: reference.content,
      skillRoot: dirname(safeRealpath(entry.skillPath) ?? resolve(entry.skillPath)),
    };
  };

  return {
    list: () => [...byName.values()].map((entry) => entry.summary),
    load: loadEntry,
    loadReference: (name, referencePath) => loadReferenceDocument(name, referencePath)?.content,
    loadReferenceDocument,
  };
}
