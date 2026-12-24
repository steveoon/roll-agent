import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import {
  AgentLifecycleBusyError,
  acquireAgentLifecycleLock,
} from "../../registry/process-manager.ts";
import { rollAccountSessionRecordSchema, type RollAccountSessionRecord } from "./schemas.ts";

/** Only this store reads or writes Roll account credentials on disk. */
export class RollAccountCredentialStore {
  readonly directory: string;

  constructor(directory: string) {
    this.directory = resolve(directory);
  }

  ensure(): void {
    for (const dir of [this.directory, resolve(this.directory, "pids")]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) {
        throw new Error("Roll 账号凭证目录必须是本地目录。");
      }
      if (process.platform !== "win32") {
        chmodSync(dir, 0o700);
      }
    }
  }

  read(): RollAccountSessionRecord | undefined {
    const path = this.sessionPath();
    if (!existsSync(path)) {
      return undefined;
    }
    if (!lstatSync(path).isFile()) {
      throw new Error("Roll 账号凭证必须存储为普通文件。");
    }
    if (process.platform !== "win32") {
      chmodSync(path, 0o600);
    }
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    return rollAccountSessionRecordSchema.parse(raw);
  }

  save(record: RollAccountSessionRecord): void {
    const parsed = rollAccountSessionRecordSchema.parse(record);
    this.ensure();
    const target = this.sessionPath();
    const temporary = `${target}.${randomUUID()}.tmp`;
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporary, "wx", 0o600);
      writeFileSync(descriptor, `${JSON.stringify(parsed)}\n`, "utf8");
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporary, target);
      if (process.platform !== "win32") {
        descriptor = openSync(dirname(target), "r");
        fsyncSync(descriptor);
        closeSync(descriptor);
        descriptor = undefined;
      }
    } finally {
      if (descriptor !== undefined) {
        closeSync(descriptor);
      }
      if (existsSync(temporary)) {
        unlinkSync(temporary);
      }
    }
  }

  clear(): boolean {
    const tokenPath = this.replyAuthorityTokenPath();
    if (existsSync(tokenPath)) {
      try {
        unlinkSync(tokenPath);
      } catch {
        // Best-effort cleanup of cached Reply Authority token file.
      }
    }
    const target = this.sessionPath();
    if (!existsSync(target)) {
      return false;
    }
    unlinkSync(target);
    return true;
  }

  replyAuthorityTokenPath(): string {
    return resolve(this.directory, "reply-authority-token.json");
  }

  async withLock<T>(
    operation: () => T | Promise<T>,
    signal?: AbortSignal,
    lockName = "roll-account",
  ): Promise<T> {
    this.ensure();
    const deadline = Date.now() + 60_000;
    while (true) {
      signal?.throwIfAborted();
      let lock;
      try {
        lock = acquireAgentLifecycleLock(this.directory, lockName);
      } catch (error) {
        if (!(error instanceof AgentLifecycleBusyError)) {
          throw error;
        }
        if (Date.now() >= deadline) {
          throw new Error("Roll 账号正在被其他进程操作，请稍后重试。");
        }
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", abort);
            resolve();
          }, 30);
          signal?.addEventListener("abort", abort, { once: true });
        });
        continue;
      }
      try {
        return await operation();
      } finally {
        lock.release();
      }
    }
  }

  private sessionPath(): string {
    return resolve(this.directory, "session.json");
  }
}
