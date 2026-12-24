import { isCancel, select } from "@clack/prompts";
import { isTemporaryRollAuthError, isTerminalRollAuthError, RollAccountError } from "./errors.ts";
import type { RollAccountLoginProgress, RollAccountStatus, RollAccountUser } from "./schemas.ts";
import { getRollAccountService } from "./service.ts";

const REFRESH_LEAD_MS = 30_000;
const LOGIN_POLL_INTERVAL_MS = 200;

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
      readonly message: string;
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

export function formatRollAccountIdentity(user: RollAccountUser): string {
  const identity = user.maskedPhone ?? user.maskedEmail ?? user.id;
  return `${user.displayName} (${identity})`;
}

export async function runInteractiveRollBrowserLogin(
  service: Pick<RollCliAuthService, "beginLogin" | "loginStatus" | "cancelLogin">,
  options: {
    readonly pollIntervalMs?: number;
    readonly writeLine?: (line: string) => void;
  } = {},
): Promise<{ readonly user: RollAccountUser; readonly message?: string }> {
  const writeLine = options.writeLine ?? ((line: string) => console.error(line));
  const pollIntervalMs = options.pollIntervalMs ?? LOGIN_POLL_INTERVAL_MS;
  const attempt = await service.beginLogin();
  const cancel = () => {
    service.cancelLogin(attempt.id);
  };
  process.once("SIGINT", cancel);

  try {
    if (attempt.browserOpened) {
      writeLine("已在系统浏览器中打开 Roll 登录页，请完成授权。按 Ctrl+C 取消。");
    } else {
      writeLine("未能自动打开系统浏览器，请手动复制以下链接完成登录：");
    }
    writeLine(`登录链接: ${attempt.authorizeUrl}`);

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

async function defaultPromptRollLogin(reason: RollCliAuthGateReason): Promise<boolean> {
  const message =
    reason === "session_expired"
      ? "Roll 登录会话已失效，需要重新登录才能继续使用"
      : "尚未登录 Roll 账号，登录后才能继续使用";
  const choice = await select<"login" | "cancel">({
    message,
    options: [
      { value: "login", label: "立即打开浏览器登录 Roll 账号" },
      { value: "cancel", label: "取消并退出" },
    ],
  });
  return !isCancel(choice) && choice === "login";
}

function formatDeniedMessage(reason: RollCliAuthGateReason, commandName: string): string {
  if (reason === "session_expired") {
    return `Roll 登录会话已失效，无法执行 \`${commandName}\`。请重新运行 \`roll login\` 完成登录。`;
  }
  return `尚未登录 Roll 账号，无法执行 \`${commandName}\`。请先运行 \`roll login\` 完成登录。`;
}

export async function ensureRollCliAuthenticated(
  options: EnsureRollCliAuthenticatedOptions = {},
): Promise<RollCliAuthGateResult> {
  const commandName = options.commandName ?? "roll";
  const service = options.service ?? getRollAccountService();
  const now = options.now ?? Date.now;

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
    const promptLogin = options.promptLogin ?? defaultPromptRollLogin;
    const shouldLogin = await promptLogin(deniedReason);
    if (!shouldLogin) {
      return {
        ok: false,
        reason: deniedReason,
        message: `已取消登录，无法执行 \`${commandName}\`。请稍后运行 \`roll login\` 完成登录。`,
      };
    }
    const runLogin = options.runLogin ?? (() => runInteractiveRollBrowserLogin(service));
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
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    ok: false,
    reason: deniedReason,
    message: formatDeniedMessage(deniedReason, commandName),
  };
}
