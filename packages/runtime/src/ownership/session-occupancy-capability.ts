export const SESSION_OCCUPANCY_CAPABILITY = {
  version: 1,
  scope: "canonical-library-and-thread",
  claims: "sqlite-sidecar-cas",
  idleOwnership: true,
  forceTakeover: false,
  legacyWriters: "unverified-sequential-only",
} as const;
