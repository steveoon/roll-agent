import { z } from "zod/v4";
import { getRollAccountService } from "../auth/roll/service.ts";
import type { CompanionFetch } from "./enrollment.ts";

const CONTROL_PLANE_TIMEOUT_MS = 15_000;

export type CompanionControlPlanePlatform = "darwin" | "win32" | "linux";

const enrollmentResponseSchema = z.object({
  code: z.string().min(6),
  workspaceId: z.string().uuid(),
  expiresAt: z.string().min(1),
  relayHost: z.string().min(1),
});

const errorPayloadSchema = z.object({
  error: z.string().optional(),
  message: z.string().optional(),
});

export type ControlPlaneEnrollmentTicket = z.infer<typeof enrollmentResponseSchema>;

export interface RollCompanionControlPlaneAuth {
  getIssuer(): string;
  getAccessToken(signal?: AbortSignal): Promise<string>;
}

export class RollCompanionControlPlaneClient {
  private readonly auth: RollCompanionControlPlaneAuth;
  private readonly fetch: CompanionFetch;

  constructor(options?: {
    readonly auth?: RollCompanionControlPlaneAuth;
    readonly fetch?: CompanionFetch;
  }) {
    this.auth = options?.auth ?? getRollAccountService();
    this.fetch = options?.fetch ?? globalThis.fetch;
  }

  getIssuer(): string {
    return this.auth.getIssuer();
  }

  async requestEnrollment(input: {
    readonly deviceName?: string;
    readonly workspacePath?: string;
    readonly platform?: CompanionControlPlanePlatform;
    readonly signal?: AbortSignal;
  }): Promise<ControlPlaneEnrollmentTicket> {
    const response = await this.authedRequest(
      "/api/companion/enrollments",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(input.deviceName === undefined ? {} : { deviceName: input.deviceName }),
          ...(input.workspacePath === undefined ? {} : { workspacePath: input.workspacePath }),
          ...(input.platform === undefined ? {} : { platform: input.platform }),
        }),
      },
      input.signal,
    );

    if (!response.ok) {
      throw new Error(await formatControlPlaneError(response, "申请 Companion 配对码失败"));
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new Error("Roll 控制面返回了无效的配对响应");
    }

    const parsed = enrollmentResponseSchema.safeParse(payload);
    if (!parsed.success) {
      throw new Error("Roll 控制面返回了无效的配对响应");
    }

    return parsed.data;
  }

  async confirmWorkspace(input: {
    readonly workspaceId: string;
    readonly deviceId: string;
    readonly deviceName?: string;
    readonly workspacePath?: string;
    readonly platform?: CompanionControlPlanePlatform;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    const response = await this.authedRequest(
      `/api/companion/workspaces/${encodeURIComponent(input.workspaceId)}/confirm`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deviceId: input.deviceId,
          ...(input.deviceName === undefined ? {} : { deviceName: input.deviceName }),
          ...(input.workspacePath === undefined ? {} : { workspacePath: input.workspacePath }),
          ...(input.platform === undefined ? {} : { platform: input.platform }),
        }),
      },
      input.signal,
    );

    if (!response.ok) {
      throw new Error(await formatControlPlaneError(response, "同步 Companion 绑定信息失败"));
    }
  }

  async revokeWorkspace(workspaceId: string, signal?: AbortSignal): Promise<boolean> {
    const response = await this.authedRequest(
      `/api/companion/workspaces/${encodeURIComponent(workspaceId)}`,
      { method: "DELETE" },
      signal,
    );

    if (response.ok || response.status === 404) {
      return true;
    }

    throw new Error(await formatControlPlaneError(response, "通知 Roll 控制面解除设备绑定失败"));
  }

  private async authedRequest(
    path: string,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<Response> {
    const accessToken = await this.auth.getAccessToken(signal);
    const baseUrl = this.auth.getIssuer().replace(/\/+$/u, "");
    const timeoutSignal = AbortSignal.timeout(CONTROL_PLANE_TIMEOUT_MS);
    const requestSignal =
      signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${accessToken}`);

    return this.fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
      signal: requestSignal,
    });
  }
}

export function detectCompanionControlPlanePlatform(
  platform: NodeJS.Platform = process.platform,
): CompanionControlPlanePlatform | undefined {
  if (platform === "darwin" || platform === "win32" || platform === "linux") {
    return platform;
  }
  return undefined;
}

async function formatControlPlaneError(response: Response, fallback: string): Promise<string> {
  if (response.status === 401) {
    return "Roll 登录会话已失效，请重新运行 roll login";
  }

  try {
    const parsed = errorPayloadSchema.safeParse(await response.json());
    if (parsed.success && parsed.data.message && parsed.data.message.trim().length > 0) {
      return `${fallback}：${parsed.data.message.trim()}`;
    }
  } catch {
    // Ignore non-JSON error bodies.
  }

  return `${fallback}（HTTP ${String(response.status)}）`;
}
