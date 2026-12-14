/**
 * finish-joining-messages — the member-facing MESSAGE codes and the D-65 activity EVENT identifiers for
 * the "finish joining for stuck members" flow (Feature 2.5), each defined once
 * (ADR 20261213-auth-rebuild-finish-joining).
 *
 * WHAT "STUCK" MEANS. A stuck account is one a real person made in the OLD system and never confirmed:
 * 36 of 90 email sign-ups in 30 days were never confirmed and none ever signed in (D-1, BUG-6, HB-1).
 * In the old system such a person was told the password was wrong on sign-in and that the account already
 * exists on sign-up — a dead end. Feature 2.5 turns sign-in, sign-up-again, forgot-password, and a one-time
 * "finish joining" email into a path that issues a FRESH confirmation code while KEEPING the account and the
 * password (D-21 parts A + B). The confirm leg itself is the already-built confirm flow (Feature 2.2,
 * confirm-code.ts) — this flow only decides the ROUTING into it and the stuck-specific events.
 *
 * THREE vocabularies, kept distinct on purpose (the same split sign-up and confirm use):
 *   1. FinishJoiningMessage (`M-…`) — what the SCREEN shows. Message KEYS, not prose; the UI renders copy
 *      from `FINISH_JOINING_MESSAGE_TEXT`, keyed by code, so one message has one wording (TR-3). Feature 2.5
 *      is the FIRST flow to need M-CONFIRM-FIRST / M-LOGIN-FAIL / M-RESET-SENT (the stuck sign-in and reset
 *      routing), so they are defined here; the later sign-in (3.1) and reset (4.x) flows re-use these keys.
 *   2. FinishJoiningEvent — the `event` field of one `auth_activity_log` row (D-65). It matches the activity
 *      schema's IDENT (`[a-z0-9_.:-]`), logged as an identifier, never free prose, and carries no secret /
 *      code / token / plain email (AUTH-BDD-0022 asserts no address appears in the admin view).
 *   3. ReasonCode / CauseTag — the CLOSED 19-code KPI list (Feature 1.9). A stuck MESSAGE maps to one
 *      EXISTING closed code where one fits; nothing is added to that list. The routing/help messages
 *      (M-CONFIRM-FIRST, M-RESET-SENT, M-CHECK-EMAIL) are NOT failures and carry `null`, tracked by their
 *      activity EVENT instead of a wrong KPI code (CLAUDE.md: never mislabel a cause).
 *
 * ONE NAME PER CONCEPT (D-6 philosophy). Where a Notion scenario spells an event differently from the
 * canonical identifier, `FINISH_JOINING_EVENT_SYNONYMS` records the spelling that collapses into it
 * (non-lossy; recorded in the ADR).
 *
 * Layer: domain — pure values + types, no I/O, no framework.
 */
import type { CauseTag, ReasonCode } from "../reason-codes/reason-codes.schema";

/** The member-facing message codes the finish-joining flow can show. Closed set. */
export const FINISH_JOINING_MESSAGES = [
  "M-CONFIRM-FIRST", // a stuck account signed in with the right password → confirm your email first; a new code was sent (0001/0006)
  "M-LOGIN-FAIL", // a stuck account signed in with the WRONG password → email and password do not match (flow chart; asserted negatively by 0001)
  "M-CHECK-EMAIL", // sign-up-again on a stuck account → the same neutral "check your email", a new code (0002) — same key sign-up uses (D-30)
  "M-RESET-SENT", // forgot-password on a stuck account → the neutral, non-enumerating reset-sent message (0003)
] as const;
export type FinishJoiningMessage = (typeof FINISH_JOINING_MESSAGES)[number];

/** The one wording per message code (TR-3). The UI renders only from here, never its own copy. */
export const FINISH_JOINING_MESSAGE_TEXT: Readonly<Record<FinishJoiningMessage, string>> =
  Object.freeze({
    "M-CONFIRM-FIRST": "Please confirm your email first. We just sent you a new code.",
    "M-LOGIN-FAIL": "Your email and password do not match.",
    "M-CHECK-EMAIL": "Check your email to finish joining.",
    "M-RESET-SENT": "If that email has an account, we sent a link to reset your password.",
  });

/**
 * The canonical finish-joining EVENT identifiers written to the activity log (D-65). One per concept.
 * `event_retention` is 90 days; no code, token, password, or raw email is ever in these rows. The confirm
 * leg's own events (signup_confirmed, code_wrong_or_expired, email_sent) are emitted by the confirm decider
 * (Feature 2.2); this flow adds only the STUCK-specific events and the admin support action.
 */
export const FINISH_JOINING_EVENTS = [
  "stuck_signin_attempt", // a stuck account was used to sign in (before the password check decides the branch)
  "stuck_recode_issued", // a stuck entry (sign-in ok / sign-up-again) issued a FRESH confirmation code, account kept (0001/0002/0006)
  "stuck_signin_wrong_password", // a stuck account signed in with the wrong password → M-LOGIN-FAIL (no code issued)
  "stuck_reset_requested", // forgot-password on a stuck account → a reset link that also confirms on use (0003)
  "stuck_account_confirmed", // a stuck account finished joining (the confirm leg succeeded) — the success KPI event (0001)
  "finish_joining_email_sent", // the one-time "finish joining" email was sent to a stuck account (D-21-A, once) (0004/0025)
  "finish_joining_email_skipped", // a stuck account was skipped because it was already emailed once — no duplicate (0025)
  "admin_resent_confirmation", // an admin (two-step) resent a standard confirmation email to a stuck member who asked (D-20) (0023/0029)
  // Cleanup + reminders (Tasks 5 + 7; D-21-C + the reminder cadence, owner 2026-12-13):
  "finish_joining_reminder_sent", // a capped, spaced finish-joining reminder (day 3/7/14) was sent (Task 7)
  "unconfirmed_removed", // a never-confirmed, never-signed-in account was hard-deleted 30 d after the email (D-21-C) (0635)
  "cleanup_skipped", // the cleanup job skipped an account because a confirmation was in flight (0637)
] as const;
export type FinishJoiningEvent = (typeof FINISH_JOINING_EVENTS)[number];

/**
 * Scenario-spelling → canonical event. The single, reviewed place that collapses a Notion spelling into
 * its canonical identifier, so the decider stays one-name-per-concept and the steps can still assert the
 * exact Notion wording. NON-LOSSY. The confirm-leg spellings (signup_confirmed) denote events emitted by
 * the confirm decider for the later leg of a stuck member's journey; they resolve to "cross-flow" so a
 * cross-flow step can name them without this flow claiming to emit them.
 */
export const FINISH_JOINING_EVENT_SYNONYMS: Readonly<
  Record<string, FinishJoiningEvent | "cross-flow">
> = Object.freeze({
  stuck_signin_attempt: "stuck_signin_attempt",
  stuck_recode_issued: "stuck_recode_issued",
  stuck_signin_wrong_password: "stuck_signin_wrong_password",
  stuck_reset_requested: "stuck_reset_requested",
  stuck_account_confirmed: "stuck_account_confirmed",
  finish_joining_email_sent: "finish_joining_email_sent",
  finish_joining_email_skipped: "finish_joining_email_skipped",
  admin_resent_confirmation: "admin_resent_confirmation",
  // Cleanup + reminder events (Tasks 5 + 7; D-21-C + the reminder cadence, owner 2026-12-13 — now DECIDED).
  // These are emitted by the cleanup decider / reminder scheduler, not the routing decider, but they share
  // this one Feature-2.5 event vocabulary so the activity-log grammar has a single home.
  finish_joining_reminder_sent: "finish_joining_reminder_sent",
  unconfirmed_removed: "unconfirmed_removed",
  cleanup_skipped: "cleanup_skipped",
  // Confirm-leg event emitted by the confirm decider (Feature 2.2), named by a cross-flow stuck scenario:
  signup_confirmed: "cross-flow",
});

/** Resolve a scenario's named event to its canonical finish-joining event (throws on an unknown name). */
export function canonicalFinishJoiningEvent(named: string): FinishJoiningEvent | "cross-flow" {
  const canonical = FINISH_JOINING_EVENT_SYNONYMS[named];
  if (!canonical)
    throw new Error(`unknown finish-joining event name "${named}" (not a declared synonym)`);
  return canonical;
}

/**
 * The CLOSED-list reason code + cause each finish-joining MESSAGE maps to for the KPI split (D-6), where
 * the closed 19-code list (Feature 1.9) has an honest fit. We map to EXISTING codes (nothing is added):
 * the wrong-password sign-in is `invalid_credentials` (person).
 *
 * DELIBERATELY PARTIAL (ADR, "honest cause mapping"): M-CONFIRM-FIRST, M-CHECK-EMAIL, and M-RESET-SENT are
 * ROUTING / help messages, not failures — the whole point of Feature 2.5 is that a stuck account is helped
 * forward, not refused. Forcing a failure KPI code onto them would mislabel a success path, so they carry
 * `null` and are tracked by their activity EVENT (stuck_recode_issued / stuck_reset_requested) instead.
 */
export const FINISH_JOINING_MESSAGE_REASON: Readonly<
  Record<FinishJoiningMessage, { reasonCode: ReasonCode; cause: CauseTag } | null>
> = Object.freeze({
  "M-CONFIRM-FIRST": null,
  "M-LOGIN-FAIL": { reasonCode: "invalid_credentials", cause: "person" },
  "M-CHECK-EMAIL": null,
  "M-RESET-SENT": null,
});
