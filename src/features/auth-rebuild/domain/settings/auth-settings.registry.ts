/**
 * Auth settings registry — the ONE home for every auth setting (settings-as-code).
 *
 * Problem this removes: settings drift. In the audit, the biggest root cause (P1, 20
 * findings) was auth settings living outside the code — in a dashboard — where they drift
 * and nothing checks them. This registry is the single typed source; every consumer imports
 * from here and nothing hardcodes a duration elsewhere in the rebuild
 * (`scripts/ci/check-auth-rebuild-settings-single-source.mjs` enforces that).
 *
 * Decided values below (Feature 1.1 extends the session family with code + password, ADR
 * 20261208-auth-rebuild-feature-1.1-settings-as-code):
 *   - session timeouts, D-72 (confirmed final 2026-12-05): member idle 8 h / admin idle 30 min /
 *     member absolute 30 d / admin absolute 8 h / warning lead 60 s
 *   - code length = 8 digits, D-37 (owner 2026-11-08; fixes HB-3); lifetime 60 min (owner 2026-12-09)
 *   - password = 12+ chars, four kinds, leaked-password check on, 72-byte cap (owner 2026-11-07)
 *   - email send rate limit = 100/hour, D-3 (owner 2026-12-09)
 *   - refresh-token reuse window = 30 s (owner 2026-12-09)
 *   - main address + redirect allow-list = the live Supabase URL config recorded as code (D-69)
 * Per-address email caps (3/hour, 6/day) are Feature 1.11's, not this registry (owner 2026-12-09).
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

/** Raw decided values. Validated against the one contract before export. */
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
    refreshReuseIntervalSeconds: 30, // owner 2026-12-09: refresh-token reuse window (behaviour in 3.3)
  },
  // D-37 (owner 2026-11-08): the confirmation OTP is 8 digits; the box, the email, and the engine
  // all read THIS value (TR-3), so an 8-vs-6 mismatch (HB-3) cannot recur. Lifetime 60 min (owner 2026-12-09).
  code: {
    length: 8,
    lifetimeMinutes: 60,
    // D-25 (owner 2026-11-07) + D-72 canonical registry: 7 wrong tries cancel the code; resend
    // waits 60 s between emails to one address; the flow then locks for one hour. Feature 2.2's
    // confirm decider reads THESE, never a literal, so the 8-vs-6 drift class (HB-3) cannot recur
    // for the limit/wait either. (D-72 homes code_try_limit/resend_wait in the 1.11 limits feature;
    // 1.11 is unbuilt, so they live in this one settings home now and move when 1.11 lands — ADR
    // 20261212-auth-rebuild-confirm records that deviation-with-reason.)
    tryLimit: 7,
    resendWaitSeconds: 60,
    lockoutMinutes: 60,
  },
  // Password policy (owner 2026-11-07): 12+ chars, four kinds, leaked-password check on, 72-byte cap.
  // The server must never accept a weaker password than the UI shows.
  password: {
    minLength: 12,
    requireUppercase: true,
    requireLowercase: true,
    requireDigit: true,
    requireSpecial: true,
    leakedPasswordCheck: true,
    maxBytes: 72,
  },
  // D-3 (owner 2026-12-09): auth-email send limit raised above the old 2/hour, sized to the Resend
  // plan and ~10x today's members. Supabase's own quota runs before the Send Email hook.
  email: {
    sendRateLimitPerHour: 100,
  },
  // Sign-up consent capture (D-18 / D-45; owner build-time spec D-81, 2026-12-12). `noticeVersion` is the
  // ONE privacy-notice/terms version stamped on every consent record written atomically with a new
  // account — the sign-up command reads THIS, never a literal, so the version a member agreed to is one
  // source (AUTH-BDD-0036). Build-time per D-18; a change is a reviewed code edit. (The optional marketing
  // opt-in's EmailOctopus key + list id are secret/config NAMES, D-4 — not here.)
  consent: {
    noticeVersion: "2026-12-12",
  },
  // Google / OAuth sign-in (Feature 2.3; D-46, owner 2026-11-08 — server-side PKCE, state bound to the
  // starting browser). `attemptLifetimeMinutes` is how long a started attempt stays usable on return; a
  // later return is refused (oauth_attempt_expired — AUTH-BDD-0475, boundary AUTH-BDD-0474). PROPOSED value
  // pending owner confirmation: D-46 decides there IS a bounded, browser-bound window; the exact minutes is
  // an open config item flagged in ADR 20261213-auth-rebuild-signup-google. The Google decider reads THIS
  // (never a literal), so confirming the value is a one-line edit. INERT: no live flow reads it yet.
  oauth: {
    attemptLifetimeMinutes: 10,
  },
  // Unconfirmed-account cleanup + finish-joining reminders (Feature 2.5 Tasks 5 + 7; D-21-C + the reminder
  // cadence, owner 2026-12-13). D-21-C: hard-delete a never-confirmed, never-signed-in account 30 days after
  // the finish-joining email (the clock runs from the email, honoring D-21-B). Reminders: a capped, spaced
  // series on days 3 / 7 / 14 from the email, within a 14-day cap that sits inside the 30-day delete window.
  // The cleanup decider + reminder scheduler read THESE (never a literal). INERT: no job runs yet.
  cleanup: {
    keepWindowDaysAfterEmail: 30,
    reminderCadenceDays: [3, 7, 14],
    reminderCapDays: 14,
  },
  // DPoP proof settings (ADR 20261118 / B1 + DPoP Spec, RFC 9449). Owner-decided values, transcribed from
  // the canonical registry on the "Auth Refactor Use Cases, BDD, and Flow Charts" page (owner set them
  // 2026-11-19, blocker B5 on the Release Plan). INERT until auth_session ramps. The three Realtime/BFF
  // values the owner also set there (realtime_session_recheck_minutes 30 min, max_sockets_per_member 10,
  // bff_data_timeout 10 s) are registered when the BFF proxy lands (PR 05c), not here.
  dpop: {
    nonceLifetimeMs: 5 * MINUTE_MS, // dpop_nonce_lifetime — server-issued nonce validity
    proofClockSkewMs: 60 * SECOND_MS, // dpop_proof_clock_skew — allowed iat drift either way
    proofMaxAgeMs: 5 * MINUTE_MS, // dpop_proof_max_age — jti held in the replay cache this long (>= skew)
  },
  // The live Supabase URL configuration recorded as code (D-69); see docs/runbooks/cowork-cutover-config.md.
  mainAddress: "https://www.techfleet.network",
  redirectAllowList: [
    "https://www.techfleet.network/**",
    "https://techfleet.network/**",
    "https://techfleetnetwork.mdenner.workers.dev/**",
  ],
};

/**
 * The validated, frozen auth-settings registry. `parse` throws at module load if a value
 * ever violates the contract (wrong shape, non-positive, warning below the WCAG floor,
 * absolute not beyond idle), so a bad setting can never reach a running flow.
 */
export const AUTH_SETTINGS: DeepReadonly<AuthSettings> = deepFreeze(
  authSettingsSchema.parse(decidedAuthSettings)
);

/**
 * Confirmation-code durations in MILLISECONDS, derived here (a settings file, the one home allowed
 * to hold a `*Ms` constant / `* 1000` conversion) from the decided minute/second values above. The
 * confirm decider (Feature 2.2) imports THESE instead of multiplying out a literal, so the
 * single-source guard stays satisfied and no flow file hardcodes a duration.
 */
export const CONFIRM_CODE_LIFETIME_MS: number = AUTH_SETTINGS.code.lifetimeMinutes * MINUTE_MS;
export const CONFIRM_RESEND_WAIT_MS: number = AUTH_SETTINGS.code.resendWaitSeconds * SECOND_MS;
export const CONFIRM_LOCKOUT_MS: number = AUTH_SETTINGS.code.lockoutMinutes * MINUTE_MS;

/**
 * The Google OAuth sign-in attempt lifetime in MILLISECONDS, derived here (the one settings home allowed to
 * hold a `*Ms` conversion) from the decided minutes above. The Google decider (Feature 2.3) imports THIS for
 * its freshness boundary (AUTH-BDD-0474/0475) instead of multiplying out a literal, so no flow/domain file
 * hardcodes a duration and the single-source guard stays satisfied.
 */
export const OAUTH_ATTEMPT_LIFETIME_MS: number =
  AUTH_SETTINGS.oauth.attemptLifetimeMinutes * MINUTE_MS;

/**
 * Unconfirmed-account cleanup + reminder durations in MILLISECONDS, derived here (the one settings home
 * allowed to hold a `*Ms` conversion) from the decided day values above. The cleanup decider (D-21-C) and the
 * reminder scheduler (Task 7) import THESE instead of multiplying out a literal, so no domain file hardcodes a
 * duration and the single-source guard stays satisfied.
 *   - `CLEANUP_KEEP_WINDOW_MS` — eligibility clock: delete only once this long has passed since the email.
 *   - `REMINDER_CADENCE_MS` — the reminder send offsets from the email, in order.
 *   - `REMINDER_CAP_MS` — no reminder is scheduled past this offset from the email.
 */
export const CLEANUP_KEEP_WINDOW_MS: number =
  AUTH_SETTINGS.cleanup.keepWindowDaysAfterEmail * DAY_MS;
export const REMINDER_CADENCE_MS: readonly number[] = AUTH_SETTINGS.cleanup.reminderCadenceDays.map(
  (d) => d * DAY_MS
);
export const REMINDER_CAP_MS: number = AUTH_SETTINGS.cleanup.reminderCapDays * DAY_MS;
