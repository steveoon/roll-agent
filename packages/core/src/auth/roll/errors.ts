export const TERMINAL_ROLL_AUTH_ERROR_CODES = new Set([
  "invalid_grant",
  "refresh_token_reused",
  "refresh_token_expired",
  "account_disabled",
  "invalid_token_response",
  "invalid_access_token",
]);

export const TEMPORARY_ROLL_AUTH_ERROR_CODES = new Set([
  "network_error",
  "discovery_failed",
  "jwks_unavailable",
]);

export class RollAccountError extends Error {
  readonly code: string;
  readonly status: number | undefined;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "RollAccountError";
    this.code = code;
    this.status = status;
  }
}

export function isTerminalRollAuthError(error: unknown): boolean {
  return error instanceof RollAccountError && TERMINAL_ROLL_AUTH_ERROR_CODES.has(error.code);
}

export function isTemporaryRollAuthError(error: unknown): boolean {
  if (!(error instanceof RollAccountError)) {
    return false;
  }
  if (TEMPORARY_ROLL_AUTH_ERROR_CODES.has(error.code)) {
    return true;
  }
  return error.status !== undefined && error.status >= 500;
}
