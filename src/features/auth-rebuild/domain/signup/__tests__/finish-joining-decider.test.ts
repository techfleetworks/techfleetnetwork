/**
 * Unit floor for the finish-joining decider (Feature 2.5). Proves the DECIDED routing rules at the vitest
 * layer; the same decider is driven identically by the executable BDD steps. The @pending:D-21 cleanup
 * scope is NOT covered here (it is not modelled until D-21 part C is decided).
 */
import { describe, it, expect } from "vitest";
import {
  decideStuckEntry,
  decideStuckConfirmed,
  decideAdminResend,
  type StuckEntryContext,
} from "../finish-joining-decider";
import { FINISH_JOINING_MESSAGE_REASON } from "../finish-joining-messages";

const ctx = (over: Partial<StuckEntryContext> = {}): StuckEntryContext => ({
  accountStatus: "stuck",
  now: 1_000_000,
  requestId: "req-1",
  ...over,
});

describe("decideStuckEntry — sign in on a stuck account (0001/0006)", () => {
  it("right password → M-CONFIRM-FIRST, a fresh code, account kept, signs in on confirm (0001)", () => {
    const d = decideStuckEntry({ entry: "sign_in", passwordMatches: true }, ctx());
    expect(d.outcome).toBe("recode_issued");
    expect(d.message).toBe("M-CONFIRM-FIRST");
    expect(d.issueNewCode).toBe(true);
    expect(d.keepAccount).toBe(true);
    expect(d.signsInOnConfirm).toBe(true);
    expect(d.reason).toBeNull();
    expect(d.events).toEqual(["stuck_signin_attempt", "stuck_recode_issued"]);
  });

  it("does NOT return M-LOGIN-FAIL on the right password (the old dead end is gone — 0001)", () => {
    const d = decideStuckEntry({ entry: "sign_in", passwordMatches: true }, ctx());
    expect(d.message).not.toBe("M-LOGIN-FAIL");
  });

  it("an account 14 months old still routes to confirm — no removal rule is applied here (0006)", () => {
    // Age is irrelevant to this decider: it never removes an account (D-21-B). The cleanup rule is D-21-C.
    const d = decideStuckEntry({ entry: "sign_in", passwordMatches: true }, ctx());
    expect(d.outcome).toBe("recode_issued");
    expect(d.keepAccount).toBe(true);
  });

  it("wrong password → M-LOGIN-FAIL, no code, invalid_credentials, account still kept", () => {
    const d = decideStuckEntry({ entry: "sign_in", passwordMatches: false }, ctx());
    expect(d.outcome).toBe("login_refused");
    expect(d.message).toBe("M-LOGIN-FAIL");
    expect(d.issueNewCode).toBe(false);
    expect(d.keepAccount).toBe(true);
    expect(d.reason).toEqual({ reasonCode: "invalid_credentials", cause: "person" });
    expect(d.events).toContain("stuck_signin_wrong_password");
  });

  it("sources its KPI reason from FINISH_JOINING_MESSAGE_REASON, not a second inline copy (single source)", () => {
    // The map is the one owner of each message -> reason fact; the decider must emit exactly what the map
    // holds for the message it chose, so the two can never silently diverge (judge-arch PR-12 finding 1).
    for (const input of [
      { entry: "sign_in", passwordMatches: true } as const, // M-CONFIRM-FIRST
      { entry: "sign_in", passwordMatches: false } as const, // M-LOGIN-FAIL
      { entry: "sign_up_again" } as const, // M-CHECK-EMAIL
      { entry: "forgot_password" } as const, // M-RESET-SENT
    ]) {
      const d = decideStuckEntry(input, ctx());
      expect(d.message).not.toBeNull();
      expect(d.reason).toEqual(FINISH_JOINING_MESSAGE_REASON[d.message!]);
    }
  });

  it("a missing passwordMatches is treated as not-matched (fail safe, never auto-confirms)", () => {
    const d = decideStuckEntry({ entry: "sign_in" }, ctx());
    expect(d.outcome).toBe("login_refused");
    expect(d.issueNewCode).toBe(false);
  });
});

describe("decideStuckEntry — sign up again (0002)", () => {
  it("single repeat → M-CHECK-EMAIL, fresh code, account kept, password kept", () => {
    const d = decideStuckEntry({ entry: "sign_up_again", priorSignupCount: 1 }, ctx());
    expect(d.outcome).toBe("recode_issued");
    expect(d.message).toBe("M-CHECK-EMAIL");
    expect(d.issueNewCode).toBe(true);
    expect(d.keepAccount).toBe(true);
    expect(d.requiresNewPasswordAtConfirm).toBe(false);
    expect(d.signsInOnConfirm).toBe(true);
  });

  it("more than one sign-up before confirm → set a new password at confirm (pre-takeover, D-56)", () => {
    const d = decideStuckEntry({ entry: "sign_up_again", priorSignupCount: 2 }, ctx());
    expect(d.requiresNewPasswordAtConfirm).toBe(true);
    expect(d.keepAccount).toBe(true);
  });

  it("defaults priorSignupCount to 1 (keep password) when unspecified", () => {
    const d = decideStuckEntry({ entry: "sign_up_again" }, ctx());
    expect(d.requiresNewPasswordAtConfirm).toBe(false);
  });
});

describe("decideStuckEntry — forgot password (0003)", () => {
  it("→ M-RESET-SENT, a reset link, account kept, never signs in on confirm (D-26)", () => {
    const d = decideStuckEntry({ entry: "forgot_password" }, ctx());
    expect(d.outcome).toBe("reset_link_sent");
    expect(d.message).toBe("M-RESET-SENT");
    expect(d.issueResetLink).toBe(true);
    expect(d.issueNewCode).toBe(false);
    expect(d.keepAccount).toBe(true);
    expect(d.signsInOnConfirm).toBe(false);
    expect(d.events).toEqual(["stuck_reset_requested"]);
  });
});

describe("decideStuckEntry — one-time finish-joining email (0004/0025, D-21-A)", () => {
  it("first send → email sent with a fresh code, signs in on confirm", () => {
    const d = decideStuckEntry({ entry: "finish_joining_email", alreadyEmailedOnce: false }, ctx());
    expect(d.outcome).toBe("email_sent");
    expect(d.issueNewCode).toBe(true);
    expect(d.signsInOnConfirm).toBe(true);
    expect(d.events).toEqual(["finish_joining_email_sent"]);
  });

  it("already emailed once → skipped, no duplicate (resume-safe — 0025)", () => {
    const d = decideStuckEntry({ entry: "finish_joining_email", alreadyEmailedOnce: true }, ctx());
    expect(d.outcome).toBe("email_skipped");
    expect(d.issueNewCode).toBe(false);
    expect(d.events).toEqual(["finish_joining_email_skipped"]);
  });
});

describe("decideStuckEntry — non-stuck accounts are not Feature 2.5's concern", () => {
  it.each(["confirmed", "none"] as const)("accountStatus=%s → no_op, nothing changes", (status) => {
    const d = decideStuckEntry(
      { entry: "sign_in", passwordMatches: true },
      ctx({ accountStatus: status })
    );
    expect(d.outcome).toBe("no_op");
    expect(d.issueNewCode).toBe(false);
    expect(d.issueResetLink).toBe(false);
    expect(d.message).toBeNull();
    expect(d.events).toEqual([]);
  });
});

describe("decideStuckConfirmed — the confirm leg succeeded (0001/0024)", () => {
  it("non-reset entry → stuck_account_confirmed, signed in, support note kept", () => {
    const r = decideStuckConfirmed("sign_in");
    expect(r.event).toBe("stuck_account_confirmed");
    expect(r.signedIn).toBe(true);
    expect(r.supportNoteKept).toBe(true);
  });

  it("reset entry → confirmed but NOT signed in (D-26)", () => {
    const r = decideStuckConfirmed("forgot_password");
    expect(r.signedIn).toBe(false);
  });
});

describe("decideAdminResend — admin resends one confirmation email (0023/0029, D-20)", () => {
  it("two-step admin, stuck target, nothing in flight → one email, audit, code never shown", () => {
    const d = decideAdminResend({ adminTwoStep: true, targetStuck: true, alreadyInFlight: false });
    expect(d.outcome).toBe("sent");
    expect(d.sendEmail).toBe(true);
    expect(d.auditRecord).toBe(true);
    expect(d.adminSeesCode).toBe(false);
    expect(d.event).toBe("admin_resent_confirmation");
  });

  it("two admins at once → the second is deduped, at most one email (0029)", () => {
    const d = decideAdminResend({ adminTwoStep: true, targetStuck: true, alreadyInFlight: true });
    expect(d.outcome).toBe("deduped");
    expect(d.sendEmail).toBe(false);
  });

  it("no step-up 2FA → refused (mfa_required): a support action needs the second factor", () => {
    const d = decideAdminResend({ adminTwoStep: false, targetStuck: true, alreadyInFlight: false });
    expect(d.outcome).toBe("refused");
    expect(d.sendEmail).toBe(false);
    expect(d.reason).toEqual({ reasonCode: "mfa_required", cause: "system" });
  });

  it("target not stuck → refused, nothing to resend", () => {
    const d = decideAdminResend({ adminTwoStep: true, targetStuck: false, alreadyInFlight: false });
    expect(d.outcome).toBe("refused");
    expect(d.sendEmail).toBe(false);
    expect(d.reason).toBeNull();
  });

  it("the admin never sees the code on any outcome", () => {
    for (const alreadyInFlight of [true, false]) {
      const d = decideAdminResend({ adminTwoStep: true, targetStuck: true, alreadyInFlight });
      expect(d.adminSeesCode).toBe(false);
    }
  });
});
