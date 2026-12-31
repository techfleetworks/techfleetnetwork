/**
 * Auth settings — the SINGLE zod contract (D-71).
 *
 * One schema file is the single source of the auth-settings shape. Every type is
 * inferred from it with `z.infer` (no codegen step). Nothing in the auth rebuild
 * declares a second shape for these values; the registry that holds the values
 * (`auth-settings.registry.ts`) is validated against this schema at module load,
 * so a wrong-shaped or out-of-range value fails fast at startup instead of at runtime
 * in a live flow.
 *
 * Durations are whole milliseconds, matching the repo's `*_MS` convention.
 *
 * Feature 1.1 (ADR 20261208-auth-rebuild-feature-1.1-settings-as-code) extends this contract
 * beyond the session family with every setting the design depends on, each pinned to a decided value:
 *   - `code` — confirmation OTP length (D-37, owner 2026-11-08: 8, fixes HB-3) + lifetime (owner 2026-12-09: 60 min).
 *   - `password` — server-enforced policy (owner 2026-11-07: 12+ chars, four kinds, leaked-check on, 72-byte cap).
 *   - `email.sendRateLimitPerHour` — the Supabase auth-email quota, raised above 2/hour (D-3; owner 2026-12-09: 100).
 *   - `session.refreshReuseIntervalSeconds` — refresh-token reuse window (owner 2026-12-09: 30 s).
 *   - `mainAddress` + `redirectAllowList` — the live Supabase URL config recorded as code (D-69).
 * Per-address email caps (3/hour, 6/day) are owned by Feature 1.11, not this registry (owner 2026-12-09).
 * Secrets are never stored here (D-4): their values stay in Supabase Vault, and the validation
 * gate reds any secret-shaped value in the file (AUTH-BDD-0944) — no secret field is needed.
 */
import { z } from "zod";

/** A positive, whole number of milliseconds. */
const durationMs = z.number().int().positive();

/** Idle + absolute bounds for one audience (member or admin). */
const sessionBoundsSchema = z
  .object({
    /** Sign the audience out after this long with NO activity. */
    idleMs: durationMs,
    /** Hard backstop measured from session start — bounds an abandoned/hijacked session. */
    absoluteMs: durationMs,
  })
  .strict()
  .refine((b) => b.absoluteMs > b.idleMs, {
    message: "absoluteMs must be greater than idleMs (the backstop cannot fire before idle)",
    path: ["absoluteMs"],
  });

/**
 * WCAG 2.2 — a timed sign-out must warn with enough time to act. The warning lead
 * must never drop below this floor. (SC 2.2.1 "Timing Adjustable".)
 */
export const SESSION_WARNING_LEAD_FLOOR_MS = 20_000;

/**
 * Confirmation OTP. `length` is the ONE code length the generator, the email, and the UI slot
 * count all read (TR-3), so an 8-vs-6 mismatch (HB-3/L-6) cannot recur. Decided value 8 (D-37);
 * the allowed range 6–10 comes from AUTH-BDD-0935's failing examples (5 and 11 must red).
 */
const codeSchema = z
  .object({
    length: z.number().int().min(6).max(10),
    /** OTP lifetime in minutes (owner 2026-12-09: 60). AUTH-BDD-0935/0937 require 0 to red. */
    lifetimeMinutes: z.number().int().positive(),
    /**
     * Wrong confirmation-code attempts allowed before the code is cancelled and its flow locks
     * (D-25, canonical registry `code_try_limit` = 7). The [1, 20] bound is a CI sanity range: a 0
     * must red (a zero limit would lock on the first keystroke; AUTH-BDD-0570/0571 need the limit
     * to admit a last-allowed try). Feature 2.2 reads THIS value, never a literal 7.
     */
    tryLimit: z.number().int().min(1).max(20),
    /**
     * Minimum wait, in seconds, between resend emails to one address (D-72 `resend_wait_seconds`
     * = 60). AUTH-BDD-0068/0692/0693 compute "minus one second" / "plus one second" from this.
     */
    resendWaitSeconds: z.number().int().positive(),
    /**
     * How long the code and its confirm flow stay locked after `tryLimit` wrong tries (D-25: one
     * hour). The VALUE is decided and pinned as config-as-code; the lock BEHAVIOUR it feeds (and
     * the open stranger-lockout sub-question) is not built in Feature 2.2 — AUTH-BDD-0083 stays
     * @pending:D-25. Pinned here so the later hardening slice reads it, never a literal.
     */
    lockoutMinutes: z.number().int().positive(),
  })
  .strict();

/** Email-sending limits. `sendRateLimitPerHour` must be strictly above the old 2/hour (D-3). */
const emailSchema = z
  .object({
    sendRateLimitPerHour: z.number().int().min(3),
  })
  .strict();

/**
 * A redirect allow-list entry: an absolute https URL or glob (e.g. `https://host/**`). Only https
 * is allowed, so a `http://` or relative entry reds. The values are the live Supabase Redirect-URL
 * configuration recorded as code (D-69); changing them is a reviewed code change.
 */
const redirectEntry = z
  .string()
  .regex(/^https:\/\/[^\s]+$/, "redirect allow-list entries must be absolute https URLs or globs");

/**
 * Server-enforced password policy (owner 2026-11-07). The server must never accept a weaker
 * password than the UI shows. `minLength` decided value is 12; the [8, 128] bound is a CI sanity
 * range (a 0 or 1 minimum must red — AUTH-BDD-0935's min_password_length=0 example). `maxBytes`
 * is the 72-byte cap. `leakedPasswordCheck` is the HaveIBeenPwned toggle (owner 2026-11-08), on.
 */
const passwordSchema = z
  .object({
    minLength: z.number().int().min(8).max(128),
    requireUppercase: z.boolean(),
    requireLowercase: z.boolean(),
    requireDigit: z.boolean(),
    requireSpecial: z.boolean(),
    leakedPasswordCheck: z.boolean(),
    maxBytes: z.number().int().positive(),
  })
  .strict();

/**
 * DPoP proof settings (ADR 20261118-auth-data-access-bff-dpop / the B1 + DPoP Spec, RFC 9449). These
 * govern how a device-bound proof is checked at the BFF. The values in the registry are OWNER-DECIDED,
 * transcribed from the canonical registry on the "Auth Refactor Use Cases" page (owner set them
 * 2026-11-19, Release Plan blocker B5). INERT until `auth_session` ramps.
 *   - `nonceLifetimeMs`  — how long a server-issued DPoP nonce stays valid.
 *   - `proofClockSkewMs` — allowed clock difference when checking a proof's `iat`.
 *   - `proofMaxAgeMs`    — how long a proof `jti` is held in the replay cache (must cover the skew window).
 * Realtime/BFF-scale settings (socket caps, data timeout, recheck) land with the data/Realtime planes
 * (PR 05b/05c), not here — this slice has no data-plane proxy to size.
 */
const dpopSchema = z
  .object({
    nonceLifetimeMs: durationMs,
    proofClockSkewMs: durationMs,
    proofMaxAgeMs: durationMs,
  })
  .strict()
  .refine((d) => d.proofMaxAgeMs >= d.proofClockSkewMs, {
    message:
      "proofMaxAgeMs must be at least proofClockSkewMs (the replay cache must outlive the skew)",
    path: ["proofMaxAgeMs"],
  });

/**
 * Consent capture at sign up (D-18, D-45; build-time UX specified by the owner 2026-12-12 as D-81).
 * `noticeVersion` is the ONE version string stamped on every consent record written with a new account,
 * so the privacy-notice/terms version a member agreed to is one source (TR-3), never a per-screen literal.
 * It is build-time per D-18 ("the wording, notice version, and news email box are set at build time");
 * changing it is a reviewed code change. The marketing opt-in's EmailOctopus API key and list id are
 * secret/config NAMES (D-4), never stored here — their values stay in Vault / Edge Function config.
 */
const consentSchema = z
  .object({
    noticeVersion: z.string().min(1),
  })
  .strict();

/**
 * Google / OAuth sign-in settings (Feature 2.3; D-46, owner 2026-11-08 — server-side PKCE). The ONE place
 * the Google sign-up path reads its tunables, never a literal, so the freshness boundary the CSRF scenarios
 * pin (AUTH-BDD-0474/0475) is one source. `attemptLifetimeMinutes` is how long a started sign-in attempt
 * (its browser-bound state + server-held PKCE verifier) stays usable on return; a return after it is refused
 * (M-LINK-INVALID / oauth_attempt_expired). The [1, 60] bound is a CI sanity range (a 0 would expire every
 * attempt instantly). VALUE pending owner confirmation — the EXISTENCE of a bounded, browser-bound window is
 * decided (D-46); the exact minutes is a tunable flagged in ADR 20261213-auth-rebuild-signup-google as an
 * open config item. Pinned here (not a literal) so the realization slice reads it and a later change is one edit.
 */
const oauthSchema = z
  .object({
    attemptLifetimeMinutes: z.number().int().min(1).max(60),
  })
  .strict();

/**
 * Unconfirmed-account cleanup + finish-joining reminders (Feature 2.5 Tasks 5 + 7; D-21-C + the reminder
 * decision, owner 2026-12-13). The ONE home for the destructive-cleanup tunables, so the cleanup decider and
 * the reminder scheduler read THESE, never a literal.
 *   - `keepWindowDaysAfterEmail` — D-21-C: hard-delete a never-confirmed, never-signed-in account this many
 *     days AFTER the finish-joining email was sent (the clock runs from the email, honoring D-21-B — the
 *     email always goes first). Decided 30. The [1, 365] bound is a CI sanity range (a 0 would delete the
 *     instant the email is sent, before anyone can act).
 *   - `reminderCadenceDays` — Task 7: capped, spaced finish-joining reminder emails, sent on these
 *     day-offsets measured from the finish-joining email. Decided [3, 7, 14].
 *   - `reminderCapDays` — Task 7: no reminder is sent past this many days from the email. Decided 14.
 * Interplay guards, enforced here so a bad combination fails fast at load: the cadence is STRICTLY
 * increasing (ordered, no duplicate send day), the last reminder is within the cap, and the whole reminder
 * series fits INSIDE the hard-delete window (cap <= keep window), so a reminder can never be scheduled for an
 * account that has already been deleted.
 */
const cleanupSchema = z
  .object({
    keepWindowDaysAfterEmail: z.number().int().min(1).max(365),
    reminderCadenceDays: z.array(z.number().int().positive()).nonempty(),
    reminderCapDays: z.number().int().positive(),
  })
  .strict()
  .refine((c) => c.reminderCadenceDays.every((d, i, a) => i === 0 || d > a[i - 1]), {
    message: "reminderCadenceDays must be strictly increasing (ordered, no duplicate send day)",
    path: ["reminderCadenceDays"],
  })
  .refine((c) => Math.max(...c.reminderCadenceDays) <= c.reminderCapDays, {
    message: "the last reminder day must be within reminderCapDays",
    path: ["reminderCadenceDays"],
  })
  .refine((c) => c.reminderCapDays <= c.keepWindowDaysAfterEmail, {
    message:
      "reminderCapDays must be within keepWindowDaysAfterEmail (a reminder can never be scheduled past the hard-delete window)",
    path: ["reminderCapDays"],
  });

export const authSettingsSchema = z
  .object({
    session: z
      .object({
        member: sessionBoundsSchema,
        admin: sessionBoundsSchema,
        /** How long before the idle sign-out the user is warned (a chance to stay in). */
        warningLeadMs: durationMs,
        /**
         * Refresh-token reuse window in seconds (owner 2026-12-09: 30). Two tabs that refresh
         * within this window both succeed (AUTH-BDD-0505); a reuse after it ends the session
         * (AUTH-BDD-0504). The reuse-detection behaviour ships with Feature 3.3; the value is
         * pinned here.
         */
        refreshReuseIntervalSeconds: z.number().int().positive(),
      })
      .strict()
      .refine((s) => s.warningLeadMs >= SESSION_WARNING_LEAD_FLOOR_MS, {
        message: `warningLeadMs must be at least the WCAG floor (${SESSION_WARNING_LEAD_FLOOR_MS} ms)`,
        path: ["warningLeadMs"],
      })
      .refine((s) => s.warningLeadMs < Math.min(s.member.idleMs, s.admin.idleMs), {
        message: "warningLeadMs must be shorter than the shortest idle timeout",
        path: ["warningLeadMs"],
      }),
    code: codeSchema,
    password: passwordSchema,
    email: emailSchema,
    consent: consentSchema,
    oauth: oauthSchema,
    cleanup: cleanupSchema,
    dpop: dpopSchema,
    /** The canonical site address (TR-1). The identity-engine Site URL is set by hand to match. */
    mainAddress: z.string().url(),
    /** The redirect allow-list (TR-1). At least one entry; every entry an absolute https URL/glob. */
    redirectAllowList: z.array(redirectEntry).nonempty(),
  })
  .strict();

/** The auth-settings shape, inferred from the one contract (D-71). */
export type AuthSettings = z.infer<typeof authSettingsSchema>;
