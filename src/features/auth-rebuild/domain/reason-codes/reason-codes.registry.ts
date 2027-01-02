/**
 * Reason-code registry — the ONE home for every auth reason code, its member-facing message, and
 * its cause tag (Feature 1.9; D-6, D-70). This is the single typed source: every consumer imports
 * from here, screen text is keyed by code from `REASON_CODE_MESSAGES`, and nothing in the rebuild
 * declares a second reason-code list (enforced by
 * `scripts/ci/check-auth-rebuild-reason-codes-single-source.mjs`).
 *
 * Membership is the 19-code closed list (TR-1/TR-7), validated against `reason-codes.schema.ts` at
 * module load — a missing code, a duplicate, an off-list code, a missing message, or a bad cause
 * tag throws at startup, so a half-filled list can never reach a live flow.
 *
 * CAUSE TAGS ARE OWNER-REVIEWED (TR-6 / Task 5). The tags below are the build's PROPOSAL following
 * D-6 (our system vs the person vs an outside service; unknown counts as our system). Changing any
 * `cause` here — or adding a code — requires owner review via CODEOWNERS on this file, because a
 * wrong tag (calling a system failure a person failure) would hide it from the later KPIs.
 *
 * INERT: nothing wires these messages into a live auth screen yet (the module is foundation-only,
 * see the module README). The rebuild screens (later PRs, Feature 1.10) render from
 * `REASON_CODE_MESSAGES`; the old frozen `src/features/auth/**` screens are untouched.
 */
import {
  reasonCodeRegistrySchema,
  type CauseTag,
  type ReasonCode,
  type ReasonCodeEntry,
} from "./reason-codes.schema";

/** Every property, recursively, is readonly — the compile-time half of "no consumer mutates the list". */
type DeepReadonly<T> = T extends (infer U)[]
  ? ReadonlyArray<DeepReadonly<U>>
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

/**
 * Recursively freeze an object graph. `Object.freeze` is SHALLOW, so freezing only the top array
 * would leave each entry's `message`/`cause` writable — a consumer could reassign a shared message.
 * Deep-freezing makes mutation throw in strict mode at every level, so immutability is structural.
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

/**
 * The decided reason-code list. One entry per code, in the closed-list order. Messages are plain
 * language (no secrets, no raw PII). `cause` tags are the build's proposal per D-6 — OWNER-REVIEWED
 * via CODEOWNERS (TR-6). Rationale for the non-obvious tags is inline.
 */
const decidedReasonCodes: ReasonCodeEntry[] = [
  {
    code: "invalid_credentials",
    message: "That email and password do not match. Check them and try again.",
    cause: "person", // D-6 example: a wrong password is the person's cause.
  },
  {
    code: "account_locked",
    message:
      "This account is locked for a little while after several failed tries. Try again later.",
    cause: "system", // our protective lockout mechanism is the proximate cause of the block.
  },
  {
    code: "captcha_required",
    message: "Please complete the quick human check to continue.",
    cause: "system", // we require the check; the person has not failed anything yet.
  },
  {
    code: "captcha_failed",
    message: "The human check did not pass. Please try it again.",
    cause: "person", // the person did not pass the challenge.
  },
  {
    code: "rate_limited",
    message: "Too many attempts right now. Please wait a moment and try again.",
    cause: "system", // our rate limit is the cause of the refusal.
  },
  {
    code: "google_only_account",
    message: "This account signs in with Google. Use the Google button to continue.",
    cause: "person", // the person used the wrong sign-in method for their account.
  },
  {
    code: "email_not_confirmed",
    message: "Please confirm your email first. Check your inbox for the confirmation link.",
    cause: "person", // D-6 example: an ignored confirmation email is the person's cause.
  },
  {
    code: "email_provider_unverified",
    message: "We could not verify your email provider. Try a different email address.",
    cause: "external", // the person's email provider is the outside cause.
  },
  {
    code: "weak_password",
    message: "Please choose a stronger password.",
    cause: "person", // the person chose the weak password.
  },
  {
    code: "same_password",
    message: "Your new password must be different from your current one.",
    cause: "person", // the person reused their current password.
  },
  {
    code: "recovery_session_expired",
    message: "This reset link has expired. Request a new one to continue.",
    cause: "person", // the person waited past the link's lifetime.
  },
  {
    code: "recovery_link_consumed",
    message: "This reset link was already used. Request a new one if you still need it.",
    cause: "person", // the person (or their mail scanner) already used the one-time link.
  },
  {
    code: "client_session_write_failed",
    message: "We could not finish signing you in on this device. Please try again.",
    cause: "system", // D-72 / Vichea invariant: OUR failure, non-punitive — never the person's.
  },
  {
    code: "mfa_required",
    message: "Enter the code from your authenticator to finish signing in.",
    cause: "system", // we require the second step; it is not a person failure.
  },
  {
    code: "mfa_invalid_code",
    message: "That code is not right. Check your authenticator and try again.",
    cause: "person", // the person entered the wrong code.
  },
  {
    code: "network_error",
    message: "We could not reach the server. Check your connection and try again.",
    cause: "external", // the network between the person and us is the outside cause.
  },
  {
    code: "service_unavailable",
    message: "Sign-in is temporarily unavailable. Please try again shortly.",
    cause: "external", // an upstream dependency (e.g. GoTrue) outage is the outside cause.
  },
  {
    code: "account_exists",
    message: "An account with this email already exists. Try signing in instead.",
    cause: "person", // the person tried to sign up with an email that already has an account.
  },
  {
    // DRAFT (Feature 3.3, D-23/D-72) — owner-reviewed via CODEOWNERS. Message wording is a first
    // draft; the owner refines the copy. No duration in the text: 8h lives once in the D-72 registry.
    // NOTE: the token "session_idle_timeout" also names a legacy AccountActivity EVENT in the
    // strangler world (src/lib/account-activity.ts) — a SEPARATE vocabulary with a different owner.
    // This is the member-facing reason code, not that event; keep the two namespaced, do not merge.
    code: "session_idle_timeout",
    message:
      "You were signed out after a stretch of inactivity. Sign in to pick up where you left off.",
    cause: "system", // our protective idle bound ended it — like account_locked, and non-punitive per D-72; never the person's.
  },
  {
    // DRAFT (Feature 3.3, D-23/D-72) — owner-reviewed via CODEOWNERS. First-draft copy; no 30d in the text (D-72 owns it).
    code: "session_absolute_limit",
    message:
      "For your security, signing in again is needed from time to time. Please sign in to continue.",
    cause: "system", // our absolute backstop ended it — our-system mechanism, non-punitive; never the person's.
  },
  {
    code: "unexpected",
    message: "Something went wrong on our end. Please try again.",
    cause: "system", // TR-2: the catch-all / unknown code MUST count as our system.
  },
];

/**
 * The validated, frozen reason-code list. `parse` throws at module load if the list is incomplete,
 * has a duplicate or off-list code, a missing message, or a bad cause tag (and pins `unexpected` to
 * `system`), so a bad list can never reach a running flow.
 */
export const REASON_CODES_REGISTRY: DeepReadonly<ReasonCodeEntry[]> = deepFreeze(
  reasonCodeRegistrySchema.parse(decidedReasonCodes)
);

/**
 * Screen text keyed by code (TR-3). Auth screens render failure text ONLY from this map, never
 * their own copy. Derived from the one registry (not a second source), frozen so it cannot be
 * mutated at runtime.
 */
export const REASON_CODE_MESSAGES: DeepReadonly<Record<ReasonCode, string>> = deepFreeze(
  Object.fromEntries(REASON_CODES_REGISTRY.map((e) => [e.code, e.message])) as Record<
    ReasonCode,
    string
  >
);

/** The cause tag for each code, derived from the one registry (for the later KPI split, D-6). */
export const REASON_CODE_CAUSES: DeepReadonly<Record<ReasonCode, CauseTag>> = deepFreeze(
  Object.fromEntries(REASON_CODES_REGISTRY.map((e) => [e.code, e.cause])) as Record<
    ReasonCode,
    CauseTag
  >
);
