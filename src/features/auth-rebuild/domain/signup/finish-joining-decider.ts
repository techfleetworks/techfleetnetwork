/**
 * finish-joining-decider — the PURE decision logic of "finish joining for stuck members" (Feature 2.5;
 * ADR 20261213-auth-rebuild-finish-joining). A stuck account is one a real person made in the OLD system
 * and never confirmed. Three member entry points (sign-in, sign-up-again, forgot-password) and one
 * admin support action each decide how that person is routed BACK into the already-built confirm flow
 * (Feature 2.2, confirm-code.ts) — keeping the account and password (D-21 parts A + B).
 *
 * WHY A PURE DECIDER. This layer decides the ROUTING only: which message the screen shows, whether a fresh
 * confirmation code or a reset link is issued, whether the member is signed in when they finish, and which
 * D-65 events are recorded. The orchestrator (the realization slice) resolves the account state + password
 * check to plain outcomes, calls the decider, then performs exactly the issue-code / send-link / send-email
 * actions it returns. The code-checking itself is NOT re-implemented here: the confirm leg reuses
 * `submitCode` / `decideResend` from confirm-code.ts. No wall clock, no I/O, no request/response.
 *
 * DECISION STATE (ticket 2.5, Decision Tracking D-21). All three parts are now DECIDED. A (one finish-joining
 * email, once) and B (never delete a human account before that email) drive the member entry routing, the
 * one-time email send-plan, the daily stuck count, and the admin resend — all executable in THIS decider.
 * Part C — the destructive cleanup rule (hard-delete a never-confirmed, never-signed-in account 30 days
 * after the finish-joining email) was decided by the owner on 2026-12-13; it, and the capped day-3/7/14
 * reminder series (Task 7), live in a SEPARATE pure decider (`cleanup-decider.ts`) so the destructive job is
 * reviewed on its own. This routing decider never deletes an account (D-21-B): `keepAccount` is always true
 * for a stuck entry; deletion eligibility is `cleanup-decider.ts`'s concern alone.
 *
 * Layer: domain — pure values, value-returning, no throw across a boundary. Alias-free relative imports
 * keep it loadable by the cucumber step-def runner.
 */
import type { CauseTag, ReasonCode } from "../reason-codes/reason-codes.schema";
import type { FinishJoiningEvent, FinishJoiningMessage } from "./finish-joining-messages";
// The message -> KPI reason-code mapping has ONE owner (FINISH_JOINING_MESSAGE_REASON). The decider reads
// `reason` from it keyed by the message it chose, so the mapping is never re-literalized here (single source
// of truth — no "kept in sync" second copy).
import { FINISH_JOINING_MESSAGE_REASON } from "./finish-joining-messages";

// ---- Member entry: sign-in / sign-up-again / forgot-password / one-time email ----------------------

/** The four entry points a stuck account can arrive through. */
export type StuckEntryPath =
  | "sign_in" // the member comes back and signs in with the password they set in the old system (0001/0006)
  | "sign_up_again" // the member signs up again with the same email (0002)
  | "forgot_password" // the member uses Forgot password (0003)
  | "finish_joining_email"; // the one-time "finish joining" email is sent to the account (0004/0025)

/** The only account state Feature 2.5 governs is `stuck`; anything else is the base flow's to handle. */
export type StuckAccountStatus = "stuck" | "confirmed" | "none";

export interface StuckEntryInput {
  entry: StuckEntryPath;
  /**
   * `sign_in` only: did the submitted password match the stored (old-rules-allowed) password? A stuck
   * account with the RIGHT password is routed to confirm (M-CONFIRM-FIRST, not M-LOGIN-FAIL — 0001); the
   * WRONG password is the ordinary credentials failure. Ignored for the other entry paths.
   */
  passwordMatches?: boolean;
  /**
   * How many DISTINCT sign-ups happened on this email before it was confirmed. More than one means the
   * pre-account-takeover risk is live, so the member must set a NEW password at confirm and every earlier
   * submitter's password is void (D-56, via the confirm leg). One sign-up keeps the password (0002).
   */
  priorSignupCount?: number;
  /** `finish_joining_email` only: has the one-time email already been sent once? (D-21-A — exactly once). */
  alreadyEmailedOnce?: boolean;
}

export interface StuckEntryContext {
  /** The account state for this email, as the identity engine reports it. Feature 2.5 acts only on `stuck`. */
  accountStatus: StuckAccountStatus;
  now: number;
  /** The one correlation id threaded through every event of this request (D-65). */
  requestId: string;
}

export interface StuckEntryDecision {
  outcome:
    | "recode_issued" // a fresh confirmation code was issued; the member finishes in the confirm flow
    | "reset_link_sent" // a password-reset link was issued (it also confirms the account when used)
    | "login_refused" // sign-in with the wrong password — the ordinary credentials failure
    | "email_sent" // the one-time finish-joining email was sent
    | "email_skipped" // the one-time email was already sent once — skipped, no duplicate (D-21-A)
    | "no_op"; // not a stuck account — Feature 2.5 does nothing; the base flow owns it
  /** The member-facing message key, or null (the email paths and no_op show no screen message). */
  message: FinishJoiningMessage | null;
  /** Issue a FRESH confirmation code (sign-in ok, sign-up-again, one-time email). Newest-only — the confirm leg checks it. */
  issueNewCode: boolean;
  /** Issue a password-reset LINK that also confirms the account when used (forgot-password, D-26). */
  issueResetLink: boolean;
  /** Feature 2.5 NEVER deletes or replaces a stuck human account (D-21-B). True for every stuck entry. */
  keepAccount: boolean;
  /** Require a NEW password at confirm (pre-account-takeover: more than one sign-up before confirm, D-56). */
  requiresNewPasswordAtConfirm: boolean;
  /** Whether finishing the flow signs the member in. A reset never signs in (D-26); the others do. */
  signsInOnConfirm: boolean;
  /** The canonical activity events to write for this request (D-65), in order. */
  events: readonly FinishJoiningEvent[];
  /** The closed-list KPI reason for a refusal, or null (routing/help messages have no honest failure fit). */
  reason: { reasonCode: ReasonCode; cause: CauseTag } | null;
}

const NO_ENTRY: Omit<StuckEntryDecision, "outcome" | "message" | "events" | "reason"> = {
  issueNewCode: false,
  issueResetLink: false,
  keepAccount: true,
  requiresNewPasswordAtConfirm: false,
  signsInOnConfirm: false,
};

/**
 * Decide one stuck-account entry. Pure. Feature 2.5 acts ONLY on a `stuck` account — a real person's
 * old-system account that was never confirmed. For every stuck entry the account is KEPT (D-21-B); the
 * decision is only how to route the person back into the confirm flow:
 *
 *   - sign_in, right password → M-CONFIRM-FIRST + a fresh code (NOT M-LOGIN-FAIL — the old dead end): 0001/0006.
 *   - sign_in, wrong password → M-LOGIN-FAIL, the ordinary credentials failure (invalid_credentials).
 *   - sign_up_again         → M-CHECK-EMAIL + a fresh code, the account kept; a repeat (>1 sign-up) sets a
 *                             new password at confirm so no earlier submitter's password survives (0002, D-56).
 *   - forgot_password       → M-RESET-SENT + a reset link that also confirms on use; a reset never signs in (0003, D-26).
 *   - finish_joining_email  → the one-time email with a fresh code, exactly once; a second send is skipped (0004/0025, D-21-A).
 */
export function decideStuckEntry(
  input: StuckEntryInput,
  ctx: StuckEntryContext
): StuckEntryDecision {
  // Feature 2.5 governs only stuck accounts. A confirmed/free email is the base flow's concern.
  if (ctx.accountStatus !== "stuck") {
    return { ...NO_ENTRY, outcome: "no_op", message: null, events: [], reason: null };
  }

  switch (input.entry) {
    case "sign_in": {
      if (input.passwordMatches === true) {
        // The right password on a stuck account: route to confirm with a fresh code, keep everything.
        return {
          ...NO_ENTRY,
          outcome: "recode_issued",
          message: "M-CONFIRM-FIRST",
          issueNewCode: true,
          signsInOnConfirm: true,
          events: ["stuck_signin_attempt", "stuck_recode_issued"],
          reason: FINISH_JOINING_MESSAGE_REASON["M-CONFIRM-FIRST"],
        };
      }
      // The wrong password is the ordinary credentials failure — no code is issued, the account is kept.
      return {
        ...NO_ENTRY,
        outcome: "login_refused",
        message: "M-LOGIN-FAIL",
        events: ["stuck_signin_attempt", "stuck_signin_wrong_password"],
        reason: FINISH_JOINING_MESSAGE_REASON["M-LOGIN-FAIL"],
      };
    }

    case "sign_up_again": {
      // The same neutral "check your email" every sign-up shows (D-30); a fresh code; the OLD account is
      // kept, never replaced (0002). More than one sign-up before confirm → set a new password at confirm.
      const repeat = (input.priorSignupCount ?? 1) > 1;
      return {
        ...NO_ENTRY,
        outcome: "recode_issued",
        message: "M-CHECK-EMAIL",
        issueNewCode: true,
        requiresNewPasswordAtConfirm: repeat,
        signsInOnConfirm: true,
        events: ["stuck_recode_issued"],
        reason: FINISH_JOINING_MESSAGE_REASON["M-CHECK-EMAIL"],
      };
    }

    case "forgot_password": {
      // A reset link that also confirms the account when used (0003). A reset never signs the member in
      // (D-26): they sign in fresh afterwards. The reset mechanism sets the new password itself.
      return {
        ...NO_ENTRY,
        outcome: "reset_link_sent",
        message: "M-RESET-SENT",
        issueResetLink: true,
        signsInOnConfirm: false,
        events: ["stuck_reset_requested"],
        reason: FINISH_JOINING_MESSAGE_REASON["M-RESET-SENT"],
      };
    }

    case "finish_joining_email": {
      if (input.alreadyEmailedOnce === true) {
        // D-21-A: exactly once. A second send is skipped with no duplicate (resume-safe — 0025).
        return {
          ...NO_ENTRY,
          outcome: "email_skipped",
          message: null,
          events: ["finish_joining_email_skipped"],
          reason: null,
        };
      }
      // The one-time "finish joining" email carries a fresh code and a Confirm button; confirming signs in.
      return {
        ...NO_ENTRY,
        outcome: "email_sent",
        message: null,
        issueNewCode: true,
        signsInOnConfirm: true,
        events: ["finish_joining_email_sent"],
        reason: null,
      };
    }
  }
}

/**
 * The outcome of a stuck account finishing the confirm leg (the confirm decider has already accepted the
 * code / reset link). Records the success KPI event and whether the member is signed in. A support note on
 * the account is NEVER cleared by confirmation (0024): confirming only flips the state, so the note stays.
 */
export interface StuckConfirmedResult {
  /** The success KPI event (0001). */
  event: FinishJoiningEvent;
  /** Signed in now, unless the member arrived via a reset (D-26 — they sign in fresh). */
  signedIn: boolean;
  /** An existing support note is preserved and now reflects the confirmed account (0024). */
  supportNoteKept: true;
}

/** Decide the post-confirm result for a stuck account that just finished joining. Pure. */
export function decideStuckConfirmed(entry: StuckEntryPath): StuckConfirmedResult {
  return {
    event: "stuck_account_confirmed",
    signedIn: entry !== "forgot_password",
    supportNoteKept: true,
  };
}

// ---- Admin support action: resend one confirmation email (Task 3, D-20) ----------------------------

export interface AdminResendInput {
  /** The admin passed two-step login — the step-up precondition for a support action (D-13 / D-20 / D-28). */
  adminTwoStep: boolean;
  /** The target account is stuck (unconfirmed from the old system) — resend only applies to a stuck account. */
  targetStuck: boolean;
  /**
   * Another resend for the SAME member is already in flight (serialized by the data layer's dedupe window).
   * Two admins pressing at once → at most ONE email is sent, and both see that one was sent (0029).
   */
  alreadyInFlight: boolean;
}

export interface AdminResendDecision {
  outcome: "sent" | "deduped" | "refused";
  /** Send ONE standard confirmation email to the MEMBER's own address (0023). */
  sendEmail: boolean;
  /** The confirmation code is NEVER shown to the admin or written to the audit record (0023). Always false. */
  adminSeesCode: false;
  /** Write an audit record naming the admin, the member, and the time (0023 / D-20 per-action record). */
  auditRecord: boolean;
  event: FinishJoiningEvent | null;
  reason: { reasonCode: ReasonCode; cause: CauseTag } | null;
}

/**
 * Decide an admin "Send confirmation email" press (D-20: resend confirmation is an allowed, per-action,
 * step-up-gated support action; the admin acts FOR the member, never AS them). Pure.
 *   - no step-up 2FA         → refused (mfa_required): a support action needs the admin's second factor.
 *   - target is not stuck    → refused (no reason): nothing to resend; the base flow owns a confirmed account.
 *   - another send in flight  → deduped: at most one email; both admins see one was sent (0029).
 *   - otherwise              → sent: one standard email to the member's own address, an audit record written.
 */
export function decideAdminResend(input: AdminResendInput): AdminResendDecision {
  if (!input.adminTwoStep) {
    return {
      outcome: "refused",
      sendEmail: false,
      adminSeesCode: false,
      auditRecord: false,
      event: null,
      reason: { reasonCode: "mfa_required", cause: "system" },
    };
  }
  if (!input.targetStuck) {
    return {
      outcome: "refused",
      sendEmail: false,
      adminSeesCode: false,
      auditRecord: false,
      event: null,
      reason: null,
    };
  }
  if (input.alreadyInFlight) {
    // The other request already won the dedupe window; this press sends nothing but still succeeds.
    return {
      outcome: "deduped",
      sendEmail: false,
      adminSeesCode: false,
      auditRecord: false,
      event: null,
      reason: null,
    };
  }
  return {
    outcome: "sent",
    sendEmail: true,
    adminSeesCode: false,
    auditRecord: true,
    event: "admin_resent_confirmation",
    reason: null,
  };
}
