/**
 * google-messages — the member-facing messages, the activity EVENT vocabulary, and the closed-reason-code
 * mapping for the Google sign-up path (Feature 2.3 + the Google-path safety checks of Feature 2.4;
 * ADR 20261213-auth-rebuild-signup-google). Three vocabularies, one home each — the SAME discipline as
 * signup-messages.ts (TR-3 one wording per code; D-65 events; the closed 19-code reason list is NOT grown):
 *
 *   1. M-codes      — keyed member-facing text. Google adds M-LINK-INVALID / M-GOOGLE-ERROR / M-GOOGLE-CANCEL;
 *                     the finish-joining leg REUSES the email flow's M-SAFETY-BLOCK / M-CONSENT-NEEDED /
 *                     M-SERVER-ERROR / M-TIMEOUT (one wording, imported, never re-declared).
 *   2. events       — the D-65 activity identifiers written to the log (IDENT grammar, no secrets).
 *   3. reason codes — the EXISTING closed list (reason-codes.schema.ts). Security refusals with no honest
 *                     KPI fit carry `null` and are tracked by their event (the signup-messages precedent).
 *
 * Layer: domain — pure values, no I/O. Alias-free relative imports keep it loadable by the cucumber runner.
 */
import type { CauseTag, ReasonCode } from "../reason-codes/reason-codes.schema";
import { SIGNUP_MESSAGE_TEXT, SIGNUP_MESSAGE_REASON, type SignupMessage } from "./signup-messages";

/** Google-specific member-facing codes. The finish-joining leg also uses the shared SignupMessage codes. */
export const GOOGLE_MESSAGES = [
  "M-LINK-INVALID", // the return link failed a CSRF/OAuth check: bad/old/reused state, stolen code, empty return
  "M-GOOGLE-ERROR", // Google or the code exchange failed, or Google gave no verified email
  "M-GOOGLE-CANCEL", // the member cancelled on Google's screen (access_denied)
] as const;
export type GoogleMessage = (typeof GOOGLE_MESSAGES)[number];

/** Every code the Google path can show: its own three plus the shared email-flow codes it reuses. */
export type GooglePathMessage = GoogleMessage | SignupMessage;

/** The one wording per Google code (TR-3). The shared codes render from signup-messages (never re-copied). */
export const GOOGLE_MESSAGE_TEXT: Readonly<Record<GoogleMessage, string>> = Object.freeze({
  "M-LINK-INVALID":
    "That sign-in link is not valid anymore. Please start again from the sign-up screen.",
  "M-GOOGLE-ERROR": "We could not finish signing you in with Google. Please try again.",
  "M-GOOGLE-CANCEL": "Google sign-in was cancelled. You can try again whenever you like.",
});

/** Render any Google-path code from the one home: the Google codes here, the shared codes from signup. */
export function googlePathMessageText(code: GooglePathMessage): string {
  return code in GOOGLE_MESSAGE_TEXT
    ? GOOGLE_MESSAGE_TEXT[code as GoogleMessage]
    : SIGNUP_MESSAGE_TEXT[code as SignupMessage];
}

/**
 * The canonical Google sign-up EVENT identifiers written to the activity log (D-65). One per concept; no
 * code, token, PKCE verifier, or raw email is ever in these rows. The joining-questions safety events
 * (safety_block / checks_missing / unexpected_field / consent_recorded / account_created / session_started)
 * are the SAME events the email flow records — the Google finish-joining leg reuses them (Task 3: the same
 * safety checks on every path).
 */
export const GOOGLE_EVENTS = [
  "google_signin_started", // the member pressed Continue with Google; the server made the PKCE attempt
  "google_signin_succeeded", // an existing member signed in with Google (exact return address, state ok) — 0996
  "signup_google_completed", // a NEW Google member finished joining: account + consent + session — 0103
  "oauth_state_mismatch", // the return state did not match the starting browser (CSRF) — 0126/0279/0471/0472
  "oauth_code_used", // the return link / code was already consumed (single-use) — 0127/0179/0473
  "oauth_verifier_missing", // the code was traded from a device with no matching PKCE verifier — 0471/0999
  "oauth_attempt_expired", // the sign-in attempt was older than its lifetime — 0474/0475
  "oauth_return_empty", // the return had neither a code nor an error — 1005
  "oauth_exchange_failed", // the code→token trade with the identity engine failed — 0116/0477
  "google_email_unverified", // Google reported the email as not verified — 0125
  "google_no_email", // Google shared no email address — 0138
  "google_canceled", // the member cancelled on Google (access_denied) — 1004
  "google_error", // Google returned a provider error (server_error / invalid_scope) — 1004
  "google_timeout", // the sign-in attempt did not return in time
  "checks_missing", // a request tried to finish joining without the safety answers — 0129
  "safety_check_error", // the sanctions/age service errored (fail closed, no account) — 0118
  "safety_block", // the sanctions or age check refused the join — 0123/0180
  "unexpected_field", // a privileged field (role) was dropped from the request — 0131/0662
  "consent_recorded", // the two required consents were written with the account — 0104
  "marketing_opt_in_recorded", // the optional EmailOctopus opt-in was written (only when ticked)
  "account_created", // the account was created
  "session_started", // a device-bound session reference was issued (D-43)
] as const;
export type GoogleEvent = (typeof GOOGLE_EVENTS)[number];

/**
 * Where the Notion scenarios name one concept two ways, the synonym maps to the ONE canonical event
 * (one name per concept, D-6). The CSRF use case says `oauth_state_mismatch`; the sign-up use case says
 * `google_state_mismatch` for the same refusal — likewise `google_exchange_failed` ≡ `oauth_exchange_failed`.
 */
export const GOOGLE_EVENT_SYNONYMS: Readonly<Record<string, GoogleEvent>> = Object.freeze({
  google_state_mismatch: "oauth_state_mismatch",
  google_exchange_failed: "oauth_exchange_failed",
  oauth_state_mismatch: "oauth_state_mismatch",
  oauth_exchange_failed: "oauth_exchange_failed",
});

/** Resolve any event name (canonical or synonym) to the one canonical identifier; throw loudly on unknown. */
export function canonicalGoogleEvent(name: string): GoogleEvent {
  if ((GOOGLE_EVENTS as readonly string[]).includes(name)) return name as GoogleEvent;
  const syn = GOOGLE_EVENT_SYNONYMS[name];
  if (syn) return syn;
  throw new Error(
    `google-messages: unknown event "${name}" (not in GOOGLE_EVENTS or a declared synonym)`
  );
}

/**
 * The CLOSED-list reason code + cause each Google MESSAGE maps to for the KPI split, where the closed
 * 19-code list has an honest fit. M-GOOGLE-ERROR maps to `service_unavailable` (an external dependency
 * failure); the no-email / unverified-email refusals also surface M-GOOGLE-ERROR and are told apart by their
 * activity EVENT (`google_no_email` / `google_email_unverified`), not a distinct KPI code. DELIBERATELY
 * PARTIAL: M-LINK-INVALID (a CSRF/OAuth
 * security refusal) and M-GOOGLE-CANCEL (a user action) have NO honest KPI fit, so they carry `null` and are
 * tracked by their activity EVENT — forcing a code would mislabel a cause (CLAUDE.md). The shared codes map
 * through signup-messages (reused, not re-decided).
 */
export const GOOGLE_MESSAGE_REASON: Readonly<
  Record<GoogleMessage, { reasonCode: ReasonCode; cause: CauseTag } | null>
> = Object.freeze({
  "M-LINK-INVALID": null,
  "M-GOOGLE-ERROR": { reasonCode: "service_unavailable", cause: "external" },
  "M-GOOGLE-CANCEL": null,
});

/** Resolve the closed reason-code for any Google-path message (Google codes here, shared codes from signup). */
export function googlePathMessageReason(
  code: GooglePathMessage
): { reasonCode: ReasonCode; cause: CauseTag } | null {
  return code in GOOGLE_MESSAGE_REASON
    ? GOOGLE_MESSAGE_REASON[code as GoogleMessage]
    : SIGNUP_MESSAGE_REASON[code as SignupMessage];
}
