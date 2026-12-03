export type AuditVerdict = "safe" | "reject";

export const PATH_AUDIT_VERDICTS = ["safe", "unverified", "outside-workspace"] as const;
export type PathAuditVerdict = (typeof PATH_AUDIT_VERDICTS)[number];

export type FlagAuditor = (argv: readonly string[]) => AuditVerdict;
