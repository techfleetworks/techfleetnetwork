/**
 * Units for the destructive cleanup + reminder deciders (Feature 2.5 Tasks 5 + 7; D-21-C + reminder cadence,
 * owner 2026-12-13). These prove the irreversible guards hold at the boundary and fail CLOSED: the only path
 * to `delete` is a never-confirmed, never-signed-in, emailed-and-elapsed account with no live confirmation.
 * The durations come from the ONE settings home, so the tests move automatically if a decided value changes.
 */
import { describe, it, expect } from "vitest";
import {
  decideCleanupEligibility,
  decideReminder,
  type CleanupAccountFacts,
  type ReminderAccountFacts,
} from "../cleanup-decider";
import {
  CLEANUP_KEEP_WINDOW_MS,
  CONFIRM_CODE_LIFETIME_MS,
  REMINDER_CADENCE_MS,
  REMINDER_CAP_MS,
} from "../../settings/auth-settings.registry";

const NOW = 1_800_000_000_000; // a fixed epoch-ms "now" for every case

/** A fully eligible account: never confirmed, never signed in, emailed just past the window, no live code. */
function eligible(overrides: Partial<CleanupAccountFacts> = {}): CleanupAccountFacts {
  return {
    confirmed: false,
    everSignedIn: false,
    finishJoiningEmailSentAt: NOW - CLEANUP_KEEP_WINDOW_MS - 1,
    lastCodeSentAt: null,
    ...overrides,
  };
}

describe("decideCleanupEligibility — D-21-C hard-delete guards (fail-closed)", () => {
  it("deletes a never-confirmed, never-signed-in account emailed past the window", () => {
    const d = decideCleanupEligibility(eligible(), { now: NOW });
    expect(d.action).toBe("delete");
    expect(d.disposition).toBe("eligible_removed");
    expect(d.event).toBe("unconfirmed_removed");
  });

  // @security / @data-lifecycle: a confirmed member is NEVER deleted, even long past the window (0636).
  it("never deletes a confirmed account, even past the window", () => {
    const d = decideCleanupEligibility(
      eligible({ confirmed: true, finishJoiningEmailSentAt: NOW - CLEANUP_KEEP_WINDOW_MS * 10 }),
      { now: NOW }
    );
    expect(d.action).toBe("keep");
    expect(d.disposition).toBe("account_confirmed");
    expect(d.event).toBeNull();
  });

  // @security: a signed-in (used) human account is NEVER deleted — D-21-C requires never-signed-in.
  it("never deletes an account that has signed in", () => {
    const d = decideCleanupEligibility(eligible({ everSignedIn: true }), { now: NOW });
    expect(d.action).toBe("keep");
    expect(d.disposition).toBe("account_signed_in");
  });

  // @security: D-21-B — no finish-joining email on record means the clock never started; never delete.
  it("never deletes an account with no finish-joining email (the email goes first)", () => {
    const d = decideCleanupEligibility(eligible({ finishJoiningEmailSentAt: null }), { now: NOW });
    expect(d.action).toBe("keep");
    expect(d.disposition).toBe("email_not_sent");
  });

  it("keeps an account still within the keep window — one ms before the boundary (0634)", () => {
    const d = decideCleanupEligibility(
      eligible({ finishJoiningEmailSentAt: NOW - CLEANUP_KEEP_WINDOW_MS + 1 }),
      { now: NOW }
    );
    expect(d.action).toBe("keep");
    expect(d.disposition).toBe("within_keep_window");
  });

  it("deletes exactly at the keep-window boundary (>= window)", () => {
    const d = decideCleanupEligibility(
      eligible({ finishJoiningEmailSentAt: NOW - CLEANUP_KEEP_WINDOW_MS }),
      { now: NOW }
    );
    expect(d.action).toBe("delete");
  });

  it("skips (keeps) an account with a confirmation in flight and records cleanup_skipped (0637)", () => {
    const d = decideCleanupEligibility(
      eligible({ lastCodeSentAt: NOW - CONFIRM_CODE_LIFETIME_MS + 1 }),
      { now: NOW }
    );
    expect(d.action).toBe("keep");
    expect(d.disposition).toBe("confirmation_in_flight");
    expect(d.event).toBe("cleanup_skipped");
  });

  it("still deletes when the last code has already expired (no live confirmation)", () => {
    const d = decideCleanupEligibility(
      eligible({ lastCodeSentAt: NOW - CONFIRM_CODE_LIFETIME_MS - 1 }),
      { now: NOW }
    );
    expect(d.action).toBe("delete");
  });

  // @security: a clock error (email "sent" in the future) is unprovable eligibility — keep, fail-closed.
  it("keeps on a future email timestamp (clock skew) rather than deleting", () => {
    const d = decideCleanupEligibility(eligible({ finishJoiningEmailSentAt: NOW + 10_000 }), {
      now: NOW,
    });
    expect(d.action).toBe("keep");
    expect(d.disposition).toBe("within_keep_window");
  });

  it("is a pure value — same input yields the same decision", () => {
    const a = eligible();
    expect(decideCleanupEligibility(a, { now: NOW })).toEqual(
      decideCleanupEligibility(a, { now: NOW })
    );
  });
});

describe("decideReminder — capped day-3/7/14 series (stop on confirm, within the window)", () => {
  function acct(overrides: Partial<ReminderAccountFacts> = {}): ReminderAccountFacts {
    return {
      confirmed: false,
      finishJoiningEmailSentAt: NOW - REMINDER_CADENCE_MS[0],
      remindersSentCount: 0,
      ...overrides,
    };
  }

  it("sends reminder #0 exactly when the first cadence day arrives", () => {
    const d = decideReminder(acct(), { now: NOW });
    expect(d.action).toBe("send");
    expect(d.reminderIndex).toBe(0);
    expect(d.remindersSentCount).toBe(1);
    expect(d.event).toBe("finish_joining_reminder_sent");
  });

  it("does not send before the first cadence day", () => {
    const d = decideReminder(acct({ finishJoiningEmailSentAt: NOW - REMINDER_CADENCE_MS[0] + 1 }), {
      now: NOW,
    });
    expect(d.action).toBe("skip");
    expect(d.disposition).toBe("not_yet_due");
  });

  it("sends the second and third reminders on their cadence days", () => {
    const second = decideReminder(
      acct({ finishJoiningEmailSentAt: NOW - REMINDER_CADENCE_MS[1], remindersSentCount: 1 }),
      { now: NOW }
    );
    expect(second.reminderIndex).toBe(1);
    const third = decideReminder(
      acct({ finishJoiningEmailSentAt: NOW - REMINDER_CADENCE_MS[2], remindersSentCount: 2 }),
      { now: NOW }
    );
    expect(third.reminderIndex).toBe(2);
  });

  it("is up to date when the latest due reminder was already sent", () => {
    const d = decideReminder(acct({ remindersSentCount: 1 }), { now: NOW });
    expect(d.action).toBe("skip");
    expect(d.disposition).toBe("up_to_date");
  });

  it("catches up without a burst — a missed run at the last cadence day sends only the latest due", () => {
    const d = decideReminder(
      acct({ finishJoiningEmailSentAt: NOW - REMINDER_CADENCE_MS[2], remindersSentCount: 0 }),
      { now: NOW }
    );
    expect(d.action).toBe("send");
    expect(d.reminderIndex).toBe(2);
    expect(d.remindersSentCount).toBe(3); // skipped earlier entries are marked done — no burst
  });

  it("sends nothing past the reminder cap (the account is on the cleanup path)", () => {
    const d = decideReminder(acct({ finishJoiningEmailSentAt: NOW - REMINDER_CAP_MS - 1 }), {
      now: NOW,
    });
    expect(d.action).toBe("skip");
    expect(d.disposition).toBe("past_cap");
  });

  it("stops the series on confirm", () => {
    const d = decideReminder(acct({ confirmed: true }), { now: NOW });
    expect(d.action).toBe("skip");
    expect(d.disposition).toBe("confirmed");
  });

  it("sends nothing with no finish-joining email on record", () => {
    const d = decideReminder(acct({ finishJoiningEmailSentAt: null }), { now: NOW });
    expect(d.action).toBe("skip");
    expect(d.disposition).toBe("email_not_sent");
  });
});
