import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SESSION_OCCUPANCY_CAPABILITY } from "../ownership/session-occupancy-capability.ts";

// V12 adds optional workspace attribution; model selection remains process-local.
export const THREAD_STORE_SCHEMA_VERSION = 12;
export const THREAD_STORE_BUSY_TIMEOUT_MS = 15_000;

export { SESSION_OCCUPANCY_CAPABILITY };

export const THREAD_LIBRARY_STATUSES = [
  "new",
  "current",
  "needs_migration",
  "unsupported",
] as const;

export type ThreadLibraryStatus = (typeof THREAD_LIBRARY_STATUSES)[number];

export interface ThreadLibraryPreflight {
  readonly databasePath: string;
  readonly physicalIdentity?: string;
  readonly writableAliasSafe?: boolean;
  readonly schemaVersion: number | null;
  readonly supportedSchemaVersion: number;
  readonly status: ThreadLibraryStatus;
}

export class ThreadLibraryMigrationRequiredError extends Error {
  readonly preflight: ThreadLibraryPreflight;
  constructor(preflight: ThreadLibraryPreflight) {
    super(
      `会话库需要显式备份升级或受支持的新版本：${preflight.status} (v${String(preflight.schemaVersion)})。请停止所有客户端后确认迁移；未修改历史。`,
    );
    this.name = "ThreadLibraryMigrationRequiredError";
    this.preflight = preflight;
  }
}

export function expandTilde(path: string): string {
  return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path;
}

export function defaultThreadsDir(): string {
  return resolve(homedir(), ".roll-agent", "threads");
}

/** Read-only preflight: does not create a directory, database, claim, or run migrations. */
export function inspectThreadLibrary(dir: string = defaultThreadsDir()): ThreadLibraryPreflight {
  const path = resolve(expandTilde(dir), "threads.db");
  if (!existsSync(path)) {
    return {
      databasePath: path,
      schemaVersion: null,
      supportedSchemaVersion: THREAD_STORE_SCHEMA_VERSION,
      status: "new",
    };
  }
  const canonical = realpathSync(path);
  const identity = statSync(canonical, { bigint: true });
  const db = new DatabaseSync(canonical, { readOnly: true });
  try {
    db.exec(
      `PRAGMA busy_timeout = ${String(THREAD_STORE_BUSY_TIMEOUT_MS)}; PRAGMA query_only = ON;`,
    );
    const row = db.prepare("PRAGMA user_version").get();
    const version = row?.user_version;
    if (typeof version !== "number") throw new Error("Invalid ThreadStore schema version");
    return {
      databasePath: canonical,
      physicalIdentity: `inode:${identity.dev}:${identity.ino}:${identity.birthtimeNs}`,
      writableAliasSafe: identity.nlink === 1n,
      schemaVersion: version,
      supportedSchemaVersion: THREAD_STORE_SCHEMA_VERSION,
      status:
        version === THREAD_STORE_SCHEMA_VERSION
          ? "current"
          : version > THREAD_STORE_SCHEMA_VERSION
            ? "unsupported"
            : "needs_migration",
    };
  } finally {
    db.close();
  }
}
