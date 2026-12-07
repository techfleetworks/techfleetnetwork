/**
 * Auth settings registry — the ONE home for every auth setting (settings-as-code).
 *
 * Problem this removes: settings drift. In the audit, the biggest root cause (P1, 20
 * findings) was auth settings living outside the code — in a dashboard — where they drift
 * and nothing checks them. This registry is the single typed source; every consumer imports
 * from here and nothing hardcodes a duration elsewhere in the rebuild
 * (`scripts/ci/check-auth-rebuild-settings-single-source.mjs` enforces that).
 *
 * Values below are the decided session timeouts, D-72 (confirmed final 2026-12-05):
 *   - member idle   = 8 hours
 *   - admin  idle   = 30 minutes
 *   - member absolute = 30 days
 *   - admin  absolute = 8 hours
 *   - warning lead  = 60 seconds
 *
 * These differ on purpose from the current live values in src/lib/session-timeout-policy.ts
 * (60 min idle / 7 day absolute, no member/admin split). This registry is INERT: nothing wires
 * it into a live flow yet (see the module README), so it changes no behaviour for live users.
 * Adopting these values is a later, flagged slice with its own ADR superseding ADR-0049's values.
 *
 * NOTE: this file deliberately does NOT declare the identifiers owned by
 * src/lib/session-timeout-policy.ts (SESSION_IDLE_TIMEOUT_MS / SESSION_ABSOLUTE_TIMEOUT_MS /
 * SESSION_IDLE_WARNING_MS) or the retired legacy clock names, so the ADR-0049 single-owner
 * guard stays satisfied — this is a separate home for the NEW model, not a second clock.
 */
import { authSettingsSchema, type AuthSettings } from "./auth-settings.schema";

/** Every property, recursively, is readonly — the compile-time half of "no consumer mutates a setting". */
type DeepReadonly<T> = T extends (infer U)[]
  ? ReadonlyArray<DeepReadonly<U>>
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

/**
 * Recursively freeze an object graph. `Object.freeze` is SHALLOW, so freezing only the top
 * object leaves `session.member.idleMs` writable — a real consumer could reassign a shared
 * setting (caught by the ASR-002 regression test). Deep-freezing makes mutation throw in strict
 * mode at every level, so the immutability guarantee is structural, not cosmetic.
 */
function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Raw decided values (D-72). Validated against the one contract before export. */
const decidedAuthSettings: AuthSettings = {
  session: {
    member: {
      idleMs: 8 * HOUR_MS, // D-72: member idle = 8 hours
      absoluteMs: 30 * DAY_MS, // D-72: member absolute = 30 days
    },
    admin: {
      idleMs: 30 * MINUTE_MS, // D-72: admin idle = 30 minutes
      absoluteMs: 8 * HOUR_MS, // D-72: admin absolute = 8 hours
    },
    warningLeadMs: 60 * SECOND_MS, // D-72: warn 60 seconds before idle sign-out
  },
};

/**
 * The validated, frozen auth-settings registry. `parse` throws at module load if a value
 * ever violates the contract (wrong shape, non-positive, warning below the WCAG floor,
 * absolute not beyond idle), so a bad setting can never reach a running flow.
 */
export const AUTH_SETTINGS: DeepReadonly<AuthSettings> = deepFreeze(
  authSettingsSchema.parse(decidedAuthSettings),
);
