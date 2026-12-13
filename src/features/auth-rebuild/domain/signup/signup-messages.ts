/**
 * signup-messages — the member-facing MESSAGE codes and the D-65 activity EVENT identifiers for the
 * email sign-up flow (Feature 2.1 + the server safety checks of Feature 2.4), each defined once
 * (ADR 20261212-auth-rebuild-signup).
 *
 * THREE vocabularies, kept distinct on purpose (the same split the confirm flow uses):
 *   1. SignupMessage (`M-…`) — what the SCREEN shows. Message KEYS, not prose; the UI renders copy from
 *      `SIGNUP_MESSAGE_TEXT`, keyed by code, so one message has one wording (TR-3).
 *   2. SignupEvent — the `event` field of one `auth_activity_log` row (D-65). It matches the activity
 *      schema's IDENT (`[a-z0-9_.:-]`), logged as an identifier, never free prose, and carries no
 *      secret / code / token / plain email (AUTH-BDD-0091).
 *   3. ReasonCode / CauseTag — the CLOSED 19-code KPI list (Feature 1.9). A sign-up MESSAGE maps to one
 *      EXISTING closed code where one fits; nothing is added to that list. Policy/validation refusals
 *      (consent, age/sanctions, missing field, email format) have NO honest fit in the closed KPI list,
 *      so they are tracked by their activity EVENT, not forced onto a wrong KPI code (CLAUDE.md: never
 *      mislabel a cause). That partiality is deliberate and recorded in the ADR.
 *
 * ONE NAME PER CONCEPT (D-6 philosophy). A few Notion scenarios spell one event two ways; rather than
 * emit two identifiers for one concept, the decider emits ONE canonical event and `SIGNUP_EVENT_SYNONYMS`
 * records the scenario spellings that collapse into it (non-lossy; recorded in the ADR).
 *
 * Layer: domain — pure values + types, no I/O, no framework.
 */
import type { CauseTag, ReasonCode } from "../reason-codes/reason-codes.schema";

/** The member-facing message codes the email sign-up flow can show. Closed set. */
export const SIGNUP_MESSAGES = [
  "M-CHECK-EMAIL", // the one neutral answer for every account state (D-30): check your email
  "M-PASSWORD-RULE", // the password breaks the server-enforced rule (D-24) or is breached (D-62)
  "M-CONSENT-NEEDED", // a REQUIRED agreement box (18+ or privacy/terms) was not ticked (D-18/D-57)
  "M-SAFETY-BLOCK", // the sanctions or age check refused the sign-up (D-57/D-58, fail closed)
  "M-CAPTCHA", // the human check is missing, stale, used, or could not load (D-8)
  "M-EMAIL-FORMAT", // the email is not a full, single-line address, or is over the length limit
  "M-FIELD-NEEDED", // a required field was empty
  "M-SEND-DOWN", // the confirmation email could not be sent (D-73) — no account is left behind
  "M-EMAIL-BUSY", // the site hit its email cap (D-51) — no account created
  "M-SERVER-ERROR", // the identity engine failed while making the account
  "M-TIMEOUT", // a dependency did not answer in time; no half-made account remains
] as const;
export type SignupMessage = (typeof SIGNUP_MESSAGES)[number];

/** The one wording per message code (TR-3). The UI renders only from here, never its own copy. */
export const SIGNUP_MESSAGE_TEXT: Readonly<Record<SignupMessage, string>> = Object.freeze({
  "M-CHECK-EMAIL": "Check your email to finish joining.",
  "M-PASSWORD-RULE":
    "Please choose a password with at least 12 characters, using upper and lower case, a number, and a symbol.",
  "M-CONSENT-NEEDED": "Please tick the required boxes to make an account.",
  "M-SAFETY-BLOCK":
    "We could not create your account. Please contact support if you think this is a mistake.",
  "M-CAPTCHA": "Please complete the quick human check to continue.",
  "M-EMAIL-FORMAT": "Please enter a full email address, like name@example.com.",
  "M-FIELD-NEEDED": "Please fill in every field.",
  "M-SEND-DOWN": "We could not send your email just now. Please try again in a moment.",
  "M-EMAIL-BUSY": "We are busy sending email right now. Please try again shortly.",
  "M-SERVER-ERROR": "Something went wrong on our side. Please try again in a few minutes.",
  "M-TIMEOUT": "That took too long. Please try again.",
});

/**
 * The canonical sign-up EVENT identifiers written to the activity log (D-65). One per concept.
 * `event_retention` is 90 days; no code, token, password, or raw email is ever in these rows
 * (AUTH-BDD-0091). The confirm/session side of the journey (code_checked, signup_confirmed,
 * session_started) is emitted by the confirm decider (Feature 2.2) and the session service, not here;
 * they are listed as synonyms so a cross-flow scenario (AUTH-BDD-0038) can name them.
 */
export const SIGNUP_EVENTS = [
  "signup_requested", // a Create account press reached the service
  "captcha_solved", // the human check passed on the server (D-8)
  "captcha_expired", // the token was stale; the check re-ran (D-8)
  "captcha_refused", // the server refused the token (reused/invalid) — carries Cloudflare's code (0078)
  "captcha_missing", // no human-check token was supplied (0076)
  "captcha_load_failed", // the Turnstile widget could not load (0057) — carries Cloudflare's code
  "safety_checks_passed", // sanctions + age passed (D-57/D-58)
  "safety_block", // sanctions or age refused, fail closed (0077)
  "account_created", // the unconfirmed account + consent were created in one step (D-45)
  "consent_recorded", // the two required consents were stored with the account, with the notice version
  "signup_email_sent", // one confirmation email was sent (D-73 synchronous)
  "email_send_failed", // the confirmation email could not be sent → the new account is compensated
  "email_send_timeout", // the email sender did not answer in time → compensate (0098)
  "email_budget_reached", // the site hit its email cap (D-51) — no account created (0054)
  "identity_engine_error", // the identity engine errored while creating the account (0055)
  "identity_engine_timeout", // the identity engine did not answer in time (0097)
  "password_rule", // a server-side password-rule refusal (0074)
  "unexpected_field", // an injected privileged field (e.g. role) was dropped (0085)
  "checks_missing", // a request skipped the screen and carried no checks (0079)
  "event_write_failed", // writing an event failed — reported, never swallowed (0058)
  "name_too_long", // a name over the limit was refused by the service (0094)
  "marketing_opt_in_recorded", // the optional marketing consent was captured for the EmailOctopus subscribe
  "signup_existing_confirmed", // a repeat sign-up hit an already-confirmed account (D-30 same response) (0144)
  "repeat_unconfirmed_signup", // a repeat sign-up hit an UNCONFIRMED account → set password at confirm (D-56) (0158)
] as const;
export type SignupEvent = (typeof SIGNUP_EVENTS)[number];

/**
 * Scenario-spelling → canonical event. The Notion BDD uses a few synonyms for one concept; this is the
 * single, reviewed place that collapses them, so the decider stays one-name-per-concept and the steps
 * can still assert the exact Notion wording. NON-LOSSY. The three cross-flow spellings (code_checked,
 * signup_confirmed, session_started) denote events emitted by the confirm decider / session service for
 * the later legs of AUTH-BDD-0038's journey; they resolve here so that scenario can name them.
 */
export const SIGNUP_EVENT_SYNONYMS: Readonly<Record<string, SignupEvent | "cross-flow">> =
  Object.freeze({
    signup_requested: "signup_requested",
    captcha_solved: "captcha_solved",
    captcha_expired: "captcha_expired",
    captcha_refused: "captcha_refused",
    captcha_missing: "captcha_missing",
    captcha_load_failed: "captcha_load_failed",
    safety_checks_passed: "safety_checks_passed",
    safety_block: "safety_block",
    account_created: "account_created",
    consent_recorded: "consent_recorded",
    signup_email_sent: "signup_email_sent",
    email_send_failed: "email_send_failed",
    email_send_timeout: "email_send_timeout",
    email_budget_reached: "email_budget_reached",
    identity_engine_error: "identity_engine_error",
    identity_engine_timeout: "identity_engine_timeout",
    password_rule: "password_rule",
    unexpected_field: "unexpected_field",
    checks_missing: "checks_missing",
    event_write_failed: "event_write_failed",
    name_too_long: "name_too_long",
    marketing_opt_in_recorded: "marketing_opt_in_recorded",
    signup_existing_confirmed: "signup_existing_confirmed",
    repeat_unconfirmed_signup: "repeat_unconfirmed_signup",
    // Scenario spellings that denote one existing concept (NON-LOSSY, reviewed here, recorded in the ADR):
    //   "signup_accepted" (AUTH-BDD-0357) is the moment the request passed every gate and the account was
    //     made — the same instant as account_created; one name, not two.
    //   "disallowed_field_dropped" (AUTH-BDD-0661) is the same event as unexpected_field (AUTH-BDD-0085):
    //     an injected privileged field was dropped, never saved.
    signup_accepted: "account_created",
    disallowed_field_dropped: "unexpected_field",
    // Cross-flow legs of AUTH-BDD-0038's journey, emitted elsewhere (confirm decider / session service):
    code_checked: "cross-flow",
    signup_confirmed: "cross-flow",
    session_started: "cross-flow",
  });

/** Resolve a scenario's named event to its canonical sign-up event (throws on an unknown name). */
export function canonicalSignupEvent(named: string): SignupEvent | "cross-flow" {
  const canonical = SIGNUP_EVENT_SYNONYMS[named];
  if (!canonical) throw new Error(`unknown sign-up event name "${named}" (not a declared synonym)`);
  return canonical;
}

/**
 * The CLOSED-list reason code + cause each sign-up MESSAGE maps to for the KPI split (D-6), where the
 * closed 19-code list (Feature 1.9) has an honest fit. We map to EXISTING codes (nothing is added):
 * a password rule/breach is `weak_password` (person); a captcha prompt is `captcha_required` (system);
 * an email cap is `rate_limited` (system); a send-down/timeout/engine failure is `service_unavailable`
 * (external) or `unexpected` (system). `M-CHECK-EMAIL` (the one neutral answer) is not a failure.
 *
 * DELIBERATELY PARTIAL (ADR, "honest cause mapping"): M-CONSENT-NEEDED, M-SAFETY-BLOCK, M-FIELD-NEEDED,
 * and M-EMAIL-FORMAT are policy/validation refusals with NO honest fit in the closed KPI list, so they
 * carry `null` here and are tracked by their activity EVENT (consent/ safety_block / etc.) instead of a
 * wrong KPI code. Forcing one would mislabel a cause (CLAUDE.md), which the reason-code list exists to prevent.
 */
export const SIGNUP_MESSAGE_REASON: Readonly<
  Record<SignupMessage, { reasonCode: ReasonCode; cause: CauseTag } | null>
> = Object.freeze({
  "M-CHECK-EMAIL": null,
  "M-PASSWORD-RULE": { reasonCode: "weak_password", cause: "person" },
  "M-CAPTCHA": { reasonCode: "captcha_required", cause: "system" },
  "M-EMAIL-BUSY": { reasonCode: "rate_limited", cause: "system" },
  "M-SEND-DOWN": { reasonCode: "service_unavailable", cause: "external" },
  "M-TIMEOUT": { reasonCode: "service_unavailable", cause: "external" },
  "M-SERVER-ERROR": { reasonCode: "unexpected", cause: "system" },
  "M-CONSENT-NEEDED": null,
  "M-SAFETY-BLOCK": null,
  "M-FIELD-NEEDED": null,
  "M-EMAIL-FORMAT": null,
});
