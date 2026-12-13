/**
 * confirm-messages — the member-facing MESSAGE codes and the D-65 activity EVENT identifiers for
 * the confirm-email flow (Feature 2.2), each defined once (ADR 20261212-auth-rebuild-confirm).
 *
 * THREE vocabularies, kept distinct on purpose:
 *   1. ConfirmMessage (`M-…`) — what the SCREEN shows. These are message keys, not prose; the UI
 *      renders copy from `CONFIRM_MESSAGE_TEXT`, keyed by code, so one message has one wording.
 *   2. ConfirmEvent — the `event` field of one `auth_activity_log` row (D-65). It matches the
 *      activity schema's IDENT (`[a-z0-9_.:-]`), so it is logged as an identifier, never free prose,
 *      and carries no secret/PII.
 *   3. ReasonCode / CauseTag — the CLOSED 19-code KPI list (Feature 1.9). A confirm failure maps to
 *      one of the EXISTING closed codes (nothing is added to that list): we re-use `email_not_confirmed`,
 *      `rate_limited`, and `account_locked` rather than grow the closed list, because every confirm
 *      failure is already one of those three causes.
 *
 * ONE NAME PER CONCEPT (D-6 philosophy). A few Notion scenarios name the same event two ways
 * ("code_accepted" vs "signup_confirmed"; "code_failed" vs "code_wrong_or_expired"). Rather than emit
 * two identifiers for one concept — the exact drift the reason-code list exists to kill — the decider
 * emits ONE canonical event and `CONFIRM_EVENT_SYNONYMS` records the scenario spellings that collapse
 * into it. The BDD steps resolve a scenario's named event through this map, so every owned scenario is
 * green against one honest taxonomy. (Recorded in the ADR as a non-lossy de-duplication.)
 *
 * Layer: domain — pure values + types, no I/O, no framework.
 */
import type { CauseTag, ReasonCode } from "../reason-codes/reason-codes.schema";

/** The member-facing message codes the confirm flow can show. Closed set. */
export const CONFIRM_MESSAGES = [
  "M-CHECK-EMAIL", // a code was (re)sent; check your email
  "M-CODE-FAIL", // the code was wrong, expired, already used, too long, or the code is cancelled
  "M-WAIT", // a resend was asked for inside the wait window
  "M-TOO-MANY", // the try limit locked THIS code; a fresh code can be asked for right away (D-25 ruling 2026-12-12)
  "M-SEND-DOWN", // the confirmation email could not be sent (D-73 synchronous send failed)
  "M-TIMEOUT", // a dependency did not answer in time
] as const;
export type ConfirmMessage = (typeof CONFIRM_MESSAGES)[number];

/** The one wording per message code (TR-3). The UI renders only from here, never its own copy. */
export const CONFIRM_MESSAGE_TEXT: Readonly<Record<ConfirmMessage, string>> = Object.freeze({
  "M-CHECK-EMAIL": "Check your email for the confirmation code.",
  "M-CODE-FAIL": "That code did not work. Enter the newest code, or ask for a new one.",
  "M-WAIT": "Please wait a few seconds before asking for another code.",
  "M-TOO-MANY": "Too many tries, so this code is locked. Ask for a new one to keep going.",
  "M-SEND-DOWN": "We could not send your email just now. Please try again in a moment.",
  "M-TIMEOUT": "That took too long. Please try again.",
});

/**
 * The canonical confirm EVENT identifiers written to the activity log (D-65). One per concept.
 * `event_retention` is 90 days; no code, token, or raw email is ever in these rows.
 */
export const CONFIRM_EVENTS = [
  "signup_confirmed", // the account was confirmed and signed in
  "code_wrong_or_expired", // a submitted code was wrong, expired, or too long
  "code_try_limit_reached", // a submit arrived after the try limit — refused before the engine
  "email_sent", // a (re)send issued a new code
] as const;
export type ConfirmEvent = (typeof CONFIRM_EVENTS)[number];

/**
 * Scenario-spelling → canonical event. The Notion BDD uses a couple of synonyms for one concept;
 * this is the single, reviewed place that collapses them, so the decider stays one-name-per-concept
 * and the steps can still assert the exact Notion wording. NON-LOSSY (both spellings denote the same
 * recorded event). Adding a spelling here is a conscious synonym declaration, not a new event.
 */
export const CONFIRM_EVENT_SYNONYMS: Readonly<Record<string, ConfirmEvent>> = Object.freeze({
  signup_confirmed: "signup_confirmed",
  code_accepted: "signup_confirmed", // AUTH-BDD-0568 spelling of the success event
  code_wrong_or_expired: "code_wrong_or_expired",
  code_failed: "code_wrong_or_expired", // AUTH-BDD-0070 spelling of the wrong-code event
  code_try_limit_reached: "code_try_limit_reached",
  email_sent: "email_sent",
});

/** Resolve a scenario's named event to its canonical confirm event (throws on an unknown name). */
export function canonicalConfirmEvent(named: string): ConfirmEvent {
  const canonical = CONFIRM_EVENT_SYNONYMS[named];
  if (!canonical) throw new Error(`unknown confirm event name "${named}" (not a declared synonym)`);
  return canonical;
}

/**
 * The CLOSED-list reason code + cause each confirm message maps to for the KPI split (D-6). We map to
 * EXISTING codes (Feature 1.9 stays a 19-code closed list — nothing is added): a locked flow is our
 * protective lock (`account_locked`, system); a wait/cap is our rate limit (`rate_limited`, system);
 * a wrong/expired/used code and a send-down are the base unconfirmed state (`email_not_confirmed`).
 * `M-CHECK-EMAIL` is a success, so it carries no failure reason.
 */
export const CONFIRM_MESSAGE_REASON: Readonly<
  Record<ConfirmMessage, { reasonCode: ReasonCode; cause: CauseTag } | null>
> = Object.freeze({
  "M-CHECK-EMAIL": null,
  "M-CODE-FAIL": { reasonCode: "email_not_confirmed", cause: "person" },
  "M-WAIT": { reasonCode: "rate_limited", cause: "system" },
  "M-TOO-MANY": { reasonCode: "account_locked", cause: "system" },
  "M-SEND-DOWN": { reasonCode: "service_unavailable", cause: "external" },
  "M-TIMEOUT": { reasonCode: "service_unavailable", cause: "external" },
});
