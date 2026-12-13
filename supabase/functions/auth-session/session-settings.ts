/**
 * session-settings — the DPoP + session-lifetime VALUES the self-contained `auth-session` edge bundle
 * needs, mirrored from the auth-settings registry (D-72, ADR 20261206 / 20261211).
 *
 * Why a mirror and not an import: the registry (src/.../auth-settings.registry.ts) is validated by `zod`,
 * a bare npm specifier the edge type-check cannot resolve under `DENO_NO_PACKAGE_JSON=1` (ADR 20261207), so
 * the edge cannot import it. The registry stays the SINGLE SOURCE OF TRUTH; this mirror is proven EQUAL to
 * it by a parity test (src/features/auth-rebuild/data-source/__tests__/edge-parity.test.ts) that imports
 * both and asserts value-for-value equality — so a drift reds CI, exactly like the single-source guard does
 * inside src/. Changing a value here without changing the registry (or vice versa) fails that test.
 *
 * Self-contained, pure, no imports: loadable by both Deno (the edge) and vitest (the parity test).
 */

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** DPoP proof settings (RFC 9449, blocker B5). Mirror of AUTH_SETTINGS.dpop. */
export const EDGE_DPOP_SETTINGS = {
  nonceLifetimeMs: 5 * MINUTE_MS,
  proofClockSkewMs: 60 * SECOND_MS,
  proofMaxAgeMs: 5 * MINUTE_MS,
} as const;

/** Per-audience idle + absolute bounds (ms). Mirror of AUTH_SETTINGS.session.member / .admin. */
export const EDGE_SESSION_SETTINGS = {
  member: { idleMs: 8 * HOUR_MS, absoluteMs: 30 * DAY_MS },
  admin: { idleMs: 30 * MINUTE_MS, absoluteMs: 8 * HOUR_MS },
} as const;
