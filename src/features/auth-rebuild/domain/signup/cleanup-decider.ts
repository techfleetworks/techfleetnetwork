/**
 * cleanup-decider — the PURE decision logic of the DESTRUCTIVE unconfirmed-account cleanup and the capped
 * finish-joining reminder series (Feature 2.5 Tasks 5 + 7; D-21-C + the reminder cadence, owner 2026-12-13;
 * ADR 20261213-auth-rebuild-cleanup). Kept SEPARATE from finish-joining-decider.ts (the member-routing slice)
 * so the one irreversible operation in Epic 2 — hard-deleting a person's account — is modelled and reviewed
 * on its own.
 *
 * WHAT D-21-C DECIDED (owner, 2026-12-13). Hard-delete an account that (a) NEVER confirmed AND (b) NEVER
 * signed in, 30 days AFTER the finish-joining email was sent. The clock runs from the EMAIL, not from signup,
 * so D-21-B is honored structurally: an account with no finish-joining email on record is NEVER eligible — the
 * email always goes first. The job is audited (every delete emits `unconfirmed_removed`, D-65), idempotent
 * (re-running deletes nothing twice), and FAIL-CLOSED: if any eligibility fact cannot be proven, the account
 * is KEPT. Deleting a human account you were not certain about is irreversible; skipping one is not.
 *
 * WHY A PURE DECIDER / INERT. This layer only DECIDES `delete` vs `keep` and `send reminder` vs `skip`, from
 * plain facts an orchestrator resolves. It performs no deletion and no send — it imports no client, touches no
 * wall clock (`now` is injected), and reads every duration from the settings registry (never a literal). The
 * realization slice (a scheduled edge function, a later flagged PR) resolves account state, calls this decider
 * in DRY-RUN first, and only then performs the delete / send and PROPAGATES the deletion across the primary
 * store, caches, indexes, and the documented backup-expiry window (see the ADR's data-lifecycle section).
 * Nothing wires this decider into a live flow yet (no production importer), so it changes nothing for the
 * ~767 live members.
 *
 * Layer: domain — pure values, value-returning, no throw across a boundary, no web/request concern. Alias-free
 * relative imports keep it loadable by the cucumber step-def runner.
 */
import {
  CLEANUP_KEEP_WINDOW_MS,
  CONFIRM_CODE_LIFETIME_MS,
  REMINDER_CADENCE_MS,
  REMINDER_CAP_MS,
} from "../settings/auth-settings.registry";
import type { FinishJoiningEvent } from "./finish-joining-messages";

// ---- Destructive cleanup: is this account eligible for hard-delete? (D-21-C, Task 5) ----------------

/**
 * The plain facts the cleanup decider needs about ONE account. An orchestrator resolves these from the
 * identity engine; they carry NO raw email, code, or password (the decision needs none, and the events it
 * yields must stay PII-free, D-65). A time field is epoch-ms or null when the event never happened.
 */
export interface CleanupAccountFacts {
  /** Has the account ever confirmed? A confirmed account is a joined member and is NEVER deleted (0636). */
  confirmed: boolean;
  /** Has the account ever signed in? D-21-C deletes only a NEVER-signed-in account (a signed-in human stays). */
  everSignedIn: boolean;
  /**
   * When the one-time finish-joining email was sent (D-21-A), or null if it was never sent. The 30-day
   * eligibility clock runs from THIS moment, so a null here means "not eligible" — the email always goes
   * first (D-21-B). An orchestrator that cannot establish this passes null, and the account is kept.
   */
  finishJoiningEmailSentAt: number | null;
  /**
   * When the most recent confirmation code was issued to this account, or null. A code still inside its
   * lifetime means a confirmation is IN FLIGHT, so the cleanup skips the account this run (0637) — deleting
   * it mid-confirmation would erase someone who is finishing right now.
   */
  lastCodeSentAt: number | null;
}

export interface CleanupContext {
  now: number;
}

/**
 * Why the cleanup kept or removed an account — a closed, PII-free set used for the decision and the audit
 * trail. Every `keep` reason names the single guard that held; `eligible_removed` is the only delete reason.
 */
export type CleanupDisposition =
  | "eligible_removed" // all guards passed: never confirmed, never signed in, emailed, 30 d elapsed, no live code
  | "account_confirmed" // the account confirmed — a joined member, never deleted (D-21-C guard; 0636)
  | "account_signed_in" // the account signed in at least once — a used human account, never deleted (D-21-C)
  | "email_not_sent" // no finish-joining email on record — the clock never started; D-21-B keeps it
  | "within_keep_window" // emailed, but fewer than keepWindow days ago — too early to delete (0634)
  | "confirmation_in_flight"; // a confirmation code is still live — skip this run, someone is finishing (0637)

export interface CleanupDecision {
  /** `delete` ONLY when every guard passes; `keep` otherwise. Fail-closed: any unproven fact ⇒ `keep`. */
  action: "delete" | "keep";
  disposition: CleanupDisposition;
  /** The audit event to record (D-65): `unconfirmed_removed` on a delete, `cleanup_skipped` on the in-flight
   * skip, else null. Never carries a code, token, or raw email. */
  event: FinishJoiningEvent | null;
}

/**
 * Decide whether ONE account is eligible for the D-21-C hard-delete. Pure, fail-closed, idempotent.
 *
 * The guards are checked in the order that keeps the MOST accounts safe first, so a positive human signal
 * (confirmed, signed in) wins before any time arithmetic. Delete requires ALL of:
 *   - never confirmed (a confirmed member is never deleted — 0636),
 *   - never signed in (a used account is never deleted),
 *   - a finish-joining email WAS sent (null ⇒ keep — D-21-B, the email goes first),
 *   - at least `keepWindow` has passed since that email (within the window ⇒ keep — 0634/0635),
 *   - no confirmation code is still live (a confirmation in flight ⇒ skip this run — 0637).
 * Any failed or unprovable guard yields `keep`; only the all-pass case yields `delete` + `unconfirmed_removed`.
 */
export function decideCleanupEligibility(
  account: CleanupAccountFacts,
  ctx: CleanupContext
): CleanupDecision {
  // Positive human signals first — never delete a joined or used account, whatever the clock says.
  if (account.confirmed) {
    return { action: "keep", disposition: "account_confirmed", event: null };
  }
  if (account.everSignedIn) {
    return { action: "keep", disposition: "account_signed_in", event: null };
  }
  // D-21-B: with no finish-joining email on record the eligibility clock never started — keep, fail-closed.
  if (!Number.isFinite(account.finishJoiningEmailSentAt)) {
    return { action: "keep", disposition: "email_not_sent", event: null };
  }
  const sinceEmail = ctx.now - (account.finishJoiningEmailSentAt as number);
  // A negative elapsed (email "sent" in the future — a clock error) is unprovable → keep, fail-closed.
  if (sinceEmail < CLEANUP_KEEP_WINDOW_MS) {
    return { action: "keep", disposition: "within_keep_window", event: null };
  }
  // A confirmation code still inside its lifetime means someone is finishing right now — skip, and record it.
  if (
    Number.isFinite(account.lastCodeSentAt) &&
    ctx.now - (account.lastCodeSentAt as number) < CONFIRM_CODE_LIFETIME_MS
  ) {
    return { action: "keep", disposition: "confirmation_in_flight", event: "cleanup_skipped" };
  }
  // All guards passed: this is a never-confirmed, never-signed-in account, emailed > keepWindow ago, with no
  // live confirmation. It is eligible for the hard-delete; the audit event records the removal.
  return { action: "delete", disposition: "eligible_removed", event: "unconfirmed_removed" };
}

// ---- Capped finish-joining reminder series (Task 7, owner 2026-12-13) --------------------------------

/**
 * The facts the reminder scheduler needs about one account. `remindersSentCount` is how many reminders have
 * already gone out (resume-safe: the scheduler sends the NEXT due one, never a duplicate). The clock anchor is
 * the same finish-joining email as the cleanup, so the whole series provably sits inside the delete window.
 */
export interface ReminderAccountFacts {
  confirmed: boolean;
  finishJoiningEmailSentAt: number | null;
  /** How many finish-joining reminders have already been sent to this account (0, 1, 2, …). */
  remindersSentCount: number;
}

/** Why the scheduler sent or skipped a reminder — a closed, PII-free set. */
export type ReminderDisposition =
  | "due" // a scheduled reminder is due and within the cap — send it
  | "confirmed" // the account confirmed — the series stops (parent interplay guard: stop on confirm)
  | "email_not_sent" // no finish-joining email on record — nothing to remind about, no clock anchor
  | "not_yet_due" // the next reminder's day has not arrived yet
  | "up_to_date" // the latest due reminder has already been sent — nothing new this run
  | "past_cap"; // past the reminder cap (and heading for cleanup) — the series is closed

export interface ReminderDecision {
  action: "send" | "skip";
  disposition: ReminderDisposition;
  /** The 0-based cadence index being sent (e.g. 0 = day 3), or null on a skip. */
  reminderIndex: number | null;
  /** The new running count after this decision — unchanged on a skip, `reminderIndex + 1` on a send. */
  remindersSentCount: number;
  /** The audit event on a send (`finish_joining_reminder_sent`), else null. */
  event: FinishJoiningEvent | null;
}

/**
 * Decide whether to send the next finish-joining reminder to ONE account. Pure, resume-safe, no double-send.
 *
 * The series stops on CONFIRM or CLEANUP and never leaves the delete window (the cadence is validated at load
 * to be strictly increasing, within the cap, and the cap within the keep window). Each run sends at most ONE
 * reminder — the LATEST cadence entry now due that has not been sent — so a missed run catches up without a
 * burst and a stale early reminder is skipped, not re-sent. An account past the cap gets no reminder (it is on
 * the cleanup path); a confirmed account gets none (it joined).
 */
export function decideReminder(
  account: ReminderAccountFacts,
  ctx: CleanupContext
): ReminderDecision {
  const sent = Math.max(0, Math.trunc(account.remindersSentCount));
  const skip = (disposition: ReminderDisposition): ReminderDecision => ({
    action: "skip",
    disposition,
    reminderIndex: null,
    remindersSentCount: sent,
    event: null,
  });

  // Stop on confirm — the member joined, so the "finish joining" series is over.
  if (account.confirmed) return skip("confirmed");
  // No email ⇒ no clock anchor and nothing to remind about (mirrors the cleanup's D-21-B guard).
  if (!Number.isFinite(account.finishJoiningEmailSentAt)) return skip("email_not_sent");

  const sinceEmail = ctx.now - (account.finishJoiningEmailSentAt as number);
  // A clock-skew negative is "not due yet", fail-safe toward not sending.
  if (sinceEmail < 0) return skip("not_yet_due");
  // Past the reminder cap the series is closed — the account is on the 30-day cleanup path, not the reminder one.
  if (sinceEmail > REMINDER_CAP_MS) return skip("past_cap");

  // The latest cadence entry whose day has arrived (−1 if none yet). Cadence is strictly increasing by schema.
  let dueIndex = -1;
  for (let i = 0; i < REMINDER_CADENCE_MS.length; i++) {
    if (REMINDER_CADENCE_MS[i] <= sinceEmail) dueIndex = i;
  }
  if (dueIndex < 0) return skip("not_yet_due");
  // The latest due reminder has already been sent (or skipped past) — nothing new to send this run.
  if (dueIndex < sent) return skip("up_to_date");

  // Send the latest-due reminder; advancing the count past any skipped earlier entries prevents a burst.
  return {
    action: "send",
    disposition: "due",
    reminderIndex: dueIndex,
    remindersSentCount: dueIndex + 1,
    event: "finish_joining_reminder_sent",
  };
}
