import { z } from "zod/v4";

export const rollAccountRoleSchema = z.enum(["user", "operator", "admin"]);

export const rollAccountUserSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  role: rollAccountRoleSchema,
  maskedPhone: z.string().nullable().optional(),
  maskedEmail: z.string().nullable().optional(),
});

export const rollAccountCredentialSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().positive(),
  savedAt: z.number().int().positive(),
  scope: z.string().min(1),
});

export const rollAccountSessionRecordSchema = z.object({
  version: z.literal(1),
  issuer: z.string().url(),
  clientId: z.string().min(1),
  user: rollAccountUserSchema,
  credentials: rollAccountCredentialSchema,
});

export const rollAccountStatusSchema = z.object({
  signedIn: z.boolean(),
  issuer: z.string().url(),
  user: rollAccountUserSchema.optional(),
  expiresAt: z.number().int().positive().optional(),
  offline: z.boolean().optional(),
  warning: z.string().optional(),
});

export const rollAccountLoginProgressSchema = z.object({
  id: z.string().min(1),
  state: z.enum([
    "waiting",
    "exchanging",
    "succeeded",
    "denied",
    "failed",
    "cancelled",
    "timed-out",
  ]),
  authorizeUrl: z.string().url(),
  browserOpened: z.boolean(),
  message: z.string().optional(),
  user: rollAccountUserSchema.optional(),
});

export const rollAccountLogoutResultSchema = z.object({
  signedOut: z.boolean(),
  hadSession: z.boolean(),
  revocationConfirmed: z.boolean(),
});

export type RollAccountRole = z.infer<typeof rollAccountRoleSchema>;
export type RollAccountUser = z.infer<typeof rollAccountUserSchema>;
export type RollAccountCredential = z.infer<typeof rollAccountCredentialSchema>;
export type RollAccountSessionRecord = z.infer<typeof rollAccountSessionRecordSchema>;
export type RollAccountStatus = z.infer<typeof rollAccountStatusSchema>;
export type RollAccountLoginProgress = z.infer<typeof rollAccountLoginProgressSchema>;
export type RollAccountLogoutResult = z.infer<typeof rollAccountLogoutResultSchema>;
