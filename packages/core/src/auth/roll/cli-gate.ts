import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import chalk from "chalk";
import { isDebugLogEnabled } from "../../cli/utils/output.ts";
import { resolveRollAuthIssuer } from "./constants.ts";
import { isTemporaryRollAuthError, isTerminalRollAuthError, RollAccountError } from "./errors.ts";
import type {
  RollAccountLoginProgress,
  RollAccountRole,
  RollAccountStatus,
  RollAccountUser,
} from "./schemas.ts";

const PROMPT_OUTPUT = process.stderr;
const REFRESH_LEAD_MS = 30_000;
const LOGIN_POLL_INTERVAL_MS = 50;
const BRAND_CYAN = "#22d3ee";
const MAX_SESSION_FILE_BYTES = 64 * 1024;
const VALID_ROLES = new Set<string>(["user", "operator", "admin"]);

const moduleExtension = import.meta.url.endsWith(".ts") ? "ts" : "js";

async function loadRollAccountService(): Promise<
  (typeof import("./service.ts"))["getRollAccountService"]
> {
  const specifier = new URL(`./service.${moduleExtension}`, import.meta.url).href;
  const mod = (await import(specifier)) as typeof import("./service.ts");
  return mod.getRollAccountService;
}

async function loadClack(): Promise<typeof import("@clack/prompts")> {
  return await import("@clack/prompts");
}

export type RollCliAuthGateReason = "login_required" | "session_expired";

export interface RollCliAuthService {
  getIssuer(): string;
  whoami(options?: {
    readonly verifyRemote?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<RollAccountStatus>;
  refresh(signal?: AbortSignal): Promise<{
    readonly refreshed: boolean;
    readonly user: RollAccountUser;
  }>;
  beginLogin(): Promise<RollAccountLoginProgress>;
  loginStatus(id: string): RollAccountLoginProgress;
  cancelLogin(id: string): RollAccountLoginProgress;
}

export type RollCliAuthGateResult =
  | {
      readonly ok: true;
      readonly user: RollAccountUser;
      readonly refreshed?: boolean;
      readonly loggedInNow?: boolean;
      readonly offlineFallback?: boolean;
      readonly warning?: string;
    }
  | {
      readonly ok: false;
      readonly reason: RollCliAuthGateReason;
      readonly commandName: string;
      readonly message: string;
      readonly handledByUi?: boolean;
    };

export interface EnsureRollCliAuthenticatedOptions {
  readonly commandName?: string;
  readonly interactiveLogin?: boolean;
  readonly service?: RollCliAuthService;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  readonly promptLogin?: (reason: RollCliAuthGateReason) => Promise<boolean>;
  readonly runLogin?: () => Promise<{ readonly user: RollAccountUser; readonly message?: string }>;
}

export interface RunInteractiveRollBrowserLoginOptions {
  readonly pollIntervalMs?: number;
  readonly writeLine?: (line: string) => void;
  /** Use rich clack spinner/intro/outro styling on TTY stderr. Defaults to stderr.isTTY when writeLine is omitted. */
  readonly interactive?: boolean;
  /** When true, caller already opened a clack intro frame (e.g. roll chat auth gate). */
  readonly embedded?: boolean;
  /** Custom closing message for interactive outro. */
  readonly outroMessage?: string;
  /** Always show the full OAuth authorize URL even when browser auto-open succeeded. */
  readonly showUrl?: boolean;
}

export function formatRollAccountIdentity(user: RollAccountUser): string {
  const identity = user.maskedPhone ?? user.maskedEmail ?? user.id;
  return `${user.displayName} (${identity})`;
}

export function formatRollIssuerHost(issuer: string): string {
  try {
    return new URL(issuer).host;
  } catch {
    return issuer;
  }
}

function formatBrandIntro(): string {
  return `${chalk.hex(BRAND_CYAN).bold("Roll")} ${chalk.dim("· 账号登录")}`;
}

function formatUserHighlight(user: RollAccountUser): string {
  const identity = user.maskedPhone ?? user.maskedEmail ?? user.id;
  return `${chalk.bold(user.displayName)} ${chalk.dim(`· ${identity}`)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNullableOptionalString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Zero-heavy-dependency fast path: reads and validates `~/.roll-agent/auth/roll/session.json`
 * with only `node:fs` so signed-in commands never pay for loading `jose`, `zod/v4`, or `@clack/prompts`.
 * Returns the cached user when the local session matches the active issuer and is well before expiry.
 */
export function tryReadValidLocalRollSession(
  options: {
    readonly homeDir?: string;
    readonly issuer?: string;
    readonly now?: () => number;
  } = {},
): RollAccountUser | undefined {
  const now = options.now ?? Date.now;
  let expectedIssuer: string;
  try {
    expectedIssuer = options.issuer ?? resolveRollAuthIssuer();
  } catch {
    return undefined;
  }

  const sessionPath = resolve(
    options.homeDir ?? homedir(),
    ".roll-agent",
    "auth",
    "roll",
    "session.json",
  );
  let rawText: string;
  try {
    const stat = lstatSync(sessionPath);
    if (!stat.isFile() || stat.size > MAX_SESSION_FILE_BYTES) {
      return undefined;
    }
    rawText = readFileSync(sessionPath, "utf8");
  } catch {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }

  if (!isPlainObject(parsed)) return undefined;
  if (parsed["version"] !== 1) return undefined;
  if (parsed["issuer"] !== expectedIssuer) return undefined;
  if (!isNonEmptyString(parsed["clientId"])) return undefined;

  const user = parsed["user"];
  const credentials = parsed["credentials"];
  if (!isPlainObject(user) || !isPlainObject(credentials)) return undefined;
  if (
    !isNonEmptyString(user["id"]) ||
    !isNonEmptyString(user["displayName"]) ||
    typeof user["role"] !== "string" ||
    !VALID_ROLES.has(user["role"]) ||
    !isNullableOptionalString(user["maskedPhone"]) ||
    !isNullableOptionalString(user["maskedEmail"])
  ) {
    return undefined;
  }
  if (
    !isNonEmptyString(credentials["accessToken"]) ||
    !isNonEmptyString(credentials["refreshToken"]) ||
    !isPositiveSafeInt(credentials["expiresAt"]) ||
    !isPositiveSafeInt(credentials["savedAt"]) ||
    !isNonEmptyString(credentials["scope"])
  ) {
    return undefined;
  }

  if (credentials["expiresAt"] <= now() + REFRESH_LEAD_MS) {
    return undefined;
  }

  return {
    id: user["id"],
    displayName: user["displayName"],
    role: user["role"] as RollAccountRole,
    ...(user["maskedPhone"] !== undefined ? { maskedPhone: user["maskedPhone"] } : {}),
    ...(user["maskedEmail"] !== undefined ? { maskedEmail: user["maskedEmail"] } : {}),
  };
}

export async function runInteractiveRollBrowserLogin(
  service: Pick<RollCliAuthService, "beginLogin" | "loginStatus" | "cancelLogin"> & {
    getIssuer?: () => string;
  },
  options: RunInteractiveRollBrowserLoginOptions = {},
): Promise<{ readonly user: RollAccountUser; readonly message?: string }> {
  const pollIntervalMs = options.pollIntervalMs ?? LOGIN_POLL_INTERVAL_MS;
  const useRichUi =
    options.writeLine === undefined && (options.interactive ?? PROMPT_OUTPUT.isTTY === true);
  const showFullUrl = options.showUrl ?? isDebugLogEnabled();
  const issuerHost = formatRollIssuerHost(service.getIssuer?.() ?? "https://roll.duliday.com");

  if (useRichUi) {
    const clack = await loadClack();
    if (!options.embedded) {
      clack.intro(formatBrandIntro(), { output: PROMPT_OUTPUT });
    }
    const spin = clack.spinner({ output: PROMPT_OUTPUT });
    let attemptId: string | undefined;
    let cancelHandler: (() => void) | undefined;

    try {
      spin.start("正在准备浏览器授权…");
      const attempt = await service.beginLogin();
      attemptId = attempt.id;
      const currentAttemptId = attempt.id;
      cancelHandler = () => {
        service.cancelLogin(currentAttemptId);
      };
      process.once("SIGINT", cancelHandler);

      if (!attempt.browserOpened || showFullUrl) {
        spin.stop(
          attempt.browserOpened
            ? `已在系统浏览器中打开授权页 ${chalk.dim(`(${issuerHost})`)}`
            : "未能自动打开系统浏览器，请手动复制以下链接完成登录",
        );
        clack.log.info(chalk.dim(attempt.authorizeUrl), { output: PROMPT_OUTPUT });
        spin.start(`等待浏览器完成授权… ${chalk.dim("(按 Ctrl+C 取消)")}`);
      } else {
        spin.message(`正在浏览器中完成授权… ${chalk.dim(`(${issuerHost} · 按 Ctrl+C 取消)`)}`);
      }

      let notifiedExchanging = false;
      while (true) {
        const progress = service.loginStatus(currentAttemptId);
        if (progress.state === "exchanging" && !notifiedExchanging) {
          notifiedExchanging = true;
          spin.message("已收到授权回调，正在验证账号身份…");
        }
        if (progress.state !== "waiting" && progress.state !== "exchanging") {
          if (progress.state !== "succeeded" || !progress.user) {
            const errorMessage = progress.message ?? "Roll 账号登录未完成。";
            if (progress.state === "cancelled") {
              spin.cancel("已取消登录");
              clack.cancel(`稍后可随时运行 ${chalk.cyan("roll login")} 完成登录`, {
                output: PROMPT_OUTPUT,
              });
            } else {
              spin.error(errorMessage);
              clack.outro(chalk.dim("请稍后重试 roll login"), { output: PROMPT_OUTPUT });
            }
            throw new RollAccountError(`login_${progress.state}`, errorMessage);
          }

          spin.stop(`已登录 ${formatUserHighlight(progress.user)}`);
          clack.outro(
            chalk.dim(options.outroMessage ?? "现在可以使用 roll chat / ask / run 等全部命令"),
            { output: PROMPT_OUTPUT },
          );
          return {
            user: progress.user,
            ...(progress.message === undefined ? {} : { message: progress.message }),
          };
        }
        await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));
      }
    } catch (error) {
      if (attemptId === undefined) {
        const message = error instanceof Error ? error.message : String(error);
        spin.error(message);
        clack.outro(chalk.dim("请检查网络连接后重试 roll login"), { output: PROMPT_OUTPUT });
      }
      throw error;
    } finally {
      if (cancelHandler !== undefined) {
        process.removeListener("SIGINT", cancelHandler);
      }
    }
  }

  const writeLine = options.writeLine ?? ((line: string) => console.error(line));
  const attempt = await service.beginLogin();
  const cancel = () => {
    service.cancelLogin(attempt.id);
  };
  process.once("SIGINT", cancel);

  try {
    if (attempt.browserOpened) {
      writeLine(`已在系统浏览器中打开 Roll 登录页（${issuerHost}），请完成授权。按 Ctrl+C 取消。`);
    } else {
      writeLine("未能自动打开系统浏览器，请手动复制以下链接完成登录：");
    }
    if (!attempt.browserOpened || showFullUrl || options.writeLine !== undefined) {
      writeLine(`登录链接: ${attempt.authorizeUrl}`);
    }

    while (true) {
      const progress = service.loginStatus(attempt.id);
      if (progress.state !== "waiting" && progress.state !== "exchanging") {
        if (progress.state !== "succeeded" || !progress.user) {
          throw new RollAccountError(
            `login_${progress.state}`,
            progress.message ?? "Roll 账号登录未完成。",
          );
        }
        return {
          user: progress.user,
          ...(progress.message === undefined ? {} : { message: progress.message }),
        };
      }
      await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  } finally {
    process.removeListener("SIGINT", cancel);
  }
}

async function defaultPromptRollLogin(
  reason: RollCliAuthGateReason,
  issuer: string,
): Promise<boolean> {
  const clack = await loadClack();
  const host = formatRollIssuerHost(issuer);
  clack.intro(formatBrandIntro(), { output: PROMPT_OUTPUT });
  if (reason === "session_expired") {
    clack.log.warn("当前设备的登录会话已失效，需要重新验证", { output: PROMPT_OUTPUT });
  }
  const choice = await clack.select<"login" | "cancel">({
    message:
      reason === "session_expired"
        ? "重新登录 Roll 账号后即可继续使用"
        : "当前尚未登录，登录后即可进入对话",
    options: [
      { value: "login", label: "打开浏览器登录", hint: host },
      { value: "cancel", label: "暂不登录", hint: "稍后运行 roll login" },
    ],
    output: PROMPT_OUTPUT,
  });
  if (clack.isCancel(choice) || choice !== "login") {
    clack.cancel(`已取消，稍后可运行 ${chalk.cyan("roll login")} 完成登录`, {
      output: PROMPT_OUTPUT,
    });
    return false;
  }
  return true;
}

function formatDeniedMessage(reason: RollCliAuthGateReason, commandName: string): string {
  if (reason === "session_expired") {
    return `Roll 登录会话已失效，无法运行 ${commandName}。请运行 roll login 重新授权。`;
  }
  return `需要先登录 Roll 账号才能运行 ${commandName}。请先运行 roll login 完成浏览器授权。`;
}

/**
 * Formats and writes a consistent two-line CLI auth denial notice to stderr.
 * No-ops when the denial was already rendered inside an interactive clack frame.
 */
export function reportRollCliAuthDenied(
  result: Extract<RollCliAuthGateResult, { readonly ok: false }>,
): void {
  if (result.handledByUi === true) {
    return;
  }
  const headline =
    result.reason === "session_expired"
      ? `Roll 登录会话已失效，无法运行 ${chalk.bold(result.commandName)}`
      : `需要先登录 Roll 账号才能运行 ${chalk.bold(result.commandName)}`;
  const action =
    result.reason === "session_expired"
      ? `运行 ${chalk.cyan("roll login")} 重新完成浏览器授权`
      : `运行 ${chalk.cyan("roll login")} 完成浏览器授权`;
  console.error(`${chalk.red("✗")} ${headline}`);
  console.error(`  ${chalk.dim(action)}`);
}

export async function ensureRollCliAuthenticated(
  options: EnsureRollCliAuthenticatedOptions = {},
): Promise<RollCliAuthGateResult> {
  const commandName = options.commandName ?? "roll";
  const now = options.now ?? Date.now;

  // Fast path: when using the default local Roll account store, check session.json directly
  // without loading jose, zod/v4, or @clack/prompts.
  if (options.service === undefined) {
    const fastUser = tryReadValidLocalRollSession({ now });
    if (fastUser !== undefined) {
      return { ok: true, user: fastUser };
    }
  }

  const service = options.service ?? (await loadRollAccountService())();

  let status: RollAccountStatus;
  try {
    status = await service.whoami({
      verifyRemote: false,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch {
    status = { signedIn: false, issuer: service.getIssuer() };
  }

  let deniedReason: RollCliAuthGateReason = "login_required";
  if (status.signedIn && status.user !== undefined && status.expiresAt !== undefined) {
    if (status.expiresAt > now() + REFRESH_LEAD_MS) {
      return { ok: true, user: status.user };
    }

    try {
      const refreshed = await service.refresh(options.signal);
      return {
        ok: true,
        user: refreshed.user,
        refreshed: refreshed.refreshed,
      };
    } catch (error) {
      if (isTemporaryRollAuthError(error)) {
        return {
          ok: true,
          user: status.user,
          offlineFallback: true,
          warning: "当前无法连接 Roll 认证服务，已使用本机缓存登录态继续。",
        };
      }
      if (isTerminalRollAuthError(error)) {
        deniedReason = "session_expired";
      } else if (status.expiresAt > now()) {
        return {
          ok: true,
          user: status.user,
          offlineFallback: true,
          warning: "刷新 Roll 登录会话暂时失败，已使用本机未过期登录态继续。",
        };
      } else {
        deniedReason = "session_expired";
      }
    }
  }

  if (options.interactiveLogin === true) {
    const usedDefaultPrompt = options.promptLogin === undefined;
    const promptLogin =
      options.promptLogin ?? ((reason) => defaultPromptRollLogin(reason, service.getIssuer()));
    const shouldLogin = await promptLogin(deniedReason);
    if (!shouldLogin) {
      return {
        ok: false,
        reason: deniedReason,
        commandName,
        message: `已取消登录，无法运行 ${commandName}。稍后可运行 roll login 完成登录。`,
        ...(usedDefaultPrompt ? { handledByUi: true } : {}),
      };
    }
    const usedDefaultLogin = options.runLogin === undefined;
    const runLogin =
      options.runLogin ??
      (() =>
        runInteractiveRollBrowserLogin(service, {
          interactive: true,
          embedded: usedDefaultPrompt,
          outroMessage: "正在进入 Roll Chat…",
        }));
    try {
      const completed = await runLogin();
      return {
        ok: true,
        user: completed.user,
        loggedInNow: true,
      };
    } catch (error) {
      return {
        ok: false,
        reason: deniedReason,
        commandName,
        message: error instanceof Error ? error.message : String(error),
        ...(usedDefaultLogin ? { handledByUi: true } : {}),
      };
    }
  }

  return {
    ok: false,
    reason: deniedReason,
    commandName,
    message: formatDeniedMessage(deniedReason, commandName),
  };
}
