/**
 * Unit proof of the confirm decider's time / limit / single-use logic (Feature 2.2). Deterministic:
 * every time-dependent case uses an injected `now`, so expiry, the resend wait, and the try limit are
 * proven here at the layer where `@/`-free relative imports resolve and no wall clock is involved. The
 * BDD steps re-run the SAME functions against the owned scenarios; this file pins the arithmetic edges.
 */
import { describe, it, expect } from "vitest";
import {
  AUTH_SETTINGS,
  CONFIRM_CODE_LIFETIME_MS,
  CONFIRM_RESEND_WAIT_MS,
} from "../../settings/auth-settings.registry";
import { checkCodeInput, submitCode, decideResend, type ConfirmCodeState } from "../confirm-code";

const LEN = AUTH_SETTINGS.code.length; // 8 (D-37) — read, never hardcoded
const LIMIT = AUTH_SETTINGS.code.tryLimit; // 7 (D-25)
const T0 = 1_000_000_000_000; // a fixed server instant
const CODE = "1".repeat(LEN); // a valid code of exactly the configured length

function freshState(over: Partial<ConfirmCodeState> = {}): ConfirmCodeState {
  return {
    code: CODE,
    issuedAt: T0,
    expiresAt: T0 + CONFIRM_CODE_LIFETIME_MS,
    tries: 0,
    consumed: false,
    lastSentAt: T0,
    ...over,
  };
}

describe("checkCodeInput — length comes from the one setting (HB-3 class)", () => {
  it("empty box is 'empty' (no request, no try) — AUTH-BDD-0095/0586", () => {
    expect(checkCodeInput("", LEN).status).toBe("empty");
    expect(checkCodeInput("   ", LEN).status).toBe("empty");
  });
  it("one digit short is 'incomplete' (Confirm stays off) — AUTH-BDD-0063", () => {
    expect(checkCodeInput("1".repeat(LEN - 1), LEN).status).toBe("incomplete");
  });
  it("exactly code_length digits is 'ready' — AUTH-BDD-0062", () => {
    const r = checkCodeInput("1".repeat(LEN), LEN);
    expect(r.status).toBe("ready");
  });
  it("a too-long paste keeps every digit as 'overflow' (not truncated) — AUTH-BDD-0064", () => {
    const raw = "1".repeat(LEN + 2);
    const r = checkCodeInput(raw, LEN);
    expect(r.status).toBe("overflow");
    expect(r.status === "overflow" && r.digits).toBe(raw); // every digit kept
  });
  it("non-digits never classify as ready", () => {
    expect(checkCodeInput("1234abcd", LEN).status).not.toBe("ready");
  });
});

describe("submitCode — the newest code confirms once", () => {
  it("the right code confirms and consumes (single-use) — AUTH-BDD-0527/0568", () => {
    const d = submitCode(freshState(), CODE, T0 + 1000, LEN, LIMIT);
    expect(d.outcome).toBe("confirmed");
    expect(d.event).toBe("signup_confirmed");
    expect(d.nextState.consumed).toBe(true);
  });
  it("a second use of the same code is refused — AUTH-BDD-0528/0529/0537", () => {
    const confirmed = submitCode(freshState(), CODE, T0 + 1000, LEN, LIMIT).nextState;
    const again = submitCode(confirmed, CODE, T0 + 2000, LEN, LIMIT);
    expect(again.outcome).toBe("rejected");
    expect(again.outcome === "rejected" && again.reason).toBe("already_used");
    expect(again.sentToEngine).toBe(false);
  });
  it("50 serialized copies of one code → exactly one confirms — AUTH-BDD-0529", () => {
    let state = freshState();
    let confirms = 0;
    for (let i = 0; i < 50; i++) {
      const d = submitCode(state, CODE, T0 + 100 + i, LEN, LIMIT);
      if (d.outcome === "confirmed") confirms++;
      state = d.nextState;
    }
    expect(confirms).toBe(1);
  });
});

describe("submitCode — expiry at the edge (injected clock)", () => {
  it("works one ms before expiry — AUTH-BDD-0067/0573", () => {
    const s = freshState();
    expect(submitCode(s, CODE, s.expiresAt - 1, LEN, LIMIT).outcome).toBe("confirmed");
  });
  it("fails at and after expiry — AUTH-BDD-0067/0574/0540", () => {
    const s = freshState();
    expect(submitCode(s, CODE, s.expiresAt, LEN, LIMIT).outcome).toBe("rejected");
    const after = submitCode(s, CODE, s.expiresAt + 1, LEN, LIMIT);
    expect(after.outcome === "rejected" && after.reason).toBe("expired");
  });
  it("an expired code is not counted as a guess", () => {
    const s = freshState({ tries: 2 });
    const d = submitCode(s, CODE, s.expiresAt + 1, LEN, LIMIT);
    expect(d.nextState.tries).toBe(2);
  });
});

describe("submitCode — the try limit (D-25 ruling 2026-12-12 — lock the code, not the member)", () => {
  it("the last allowed wrong try is still checked — AUTH-BDD-0570", () => {
    const s = freshState({ tries: LIMIT - 1 });
    expect(submitCode(s, CODE, T0 + 1000, LEN, LIMIT).outcome).toBe("confirmed");
  });
  it("at the limit the code is locked (M-TOO-MANY) and never reaches the engine — AUTH-BDD-0571/0083", () => {
    const s = freshState({ tries: LIMIT });
    const d = submitCode(s, CODE, T0 + 1000, LEN, LIMIT);
    expect(d.outcome).toBe("rejected");
    expect(d.outcome === "rejected" && d.reason).toBe("try_limit_reached");
    expect(d.outcome === "rejected" && d.message).toBe("M-TOO-MANY"); // the locked-code message (D-25)
    expect(d.event).toBe("code_try_limit_reached");
    expect(d.sentToEngine).toBe(false); // even the RIGHT code is refused before the engine
  });
  it("many guesses → no more than try-limit reach the engine; over-limit ones show M-TOO-MANY — AUTH-BDD-0581", () => {
    let state = freshState();
    let reachedEngine = 0;
    let lastMessage: string | null = null;
    for (let i = 0; i < LIMIT + 10; i++) {
      const d = submitCode(state, "9".repeat(LEN), T0 + 100 + i, LEN, LIMIT); // all wrong
      if (d.sentToEngine) reachedEngine++;
      if (d.outcome === "rejected") lastMessage = d.message;
      state = d.nextState;
    }
    expect(reachedEngine).toBeLessThanOrEqual(LIMIT);
    expect(reachedEngine).toBe(LIMIT);
    expect(lastMessage).toBe("M-TOO-MANY"); // guesses past the limit are the locked-code message
  });
  it("lock the code, NOT the member: a resend after the limit issues a fresh code at once — AUTH-BDD-0083/0572", () => {
    const s = freshState({ tries: LIMIT, lastSentAt: T0 });
    // Even with ZERO elapsed time (well inside the resend wait), the locked-code member is NOT blocked.
    const d = decideResend(s, T0, () => "2".repeat(LEN));
    expect(d.outcome).toBe("sent");
    expect(d.nextState.tries).toBe(0); // the fresh code's try count restarts
    expect(d.nextState.code).toBe("2".repeat(LEN));
  });
});

describe("submitCode — empty/overflow counting rules", () => {
  it("an empty submit is not counted — AUTH-BDD-0586", () => {
    const s = freshState({ tries: 3 });
    const d = submitCode(s, "", T0 + 1000, LEN, LIMIT);
    expect(d.sentToEngine).toBe(false);
    expect(d.nextState.tries).toBe(3);
  });
  it("a too-long code counts as one wrong try, not sent to the engine — AUTH-BDD-0587/0064", () => {
    const s = freshState({ tries: 1 });
    const d = submitCode(s, "1".repeat(LEN + 2), T0 + 1000, LEN, LIMIT);
    expect(d.outcome).toBe("rejected");
    expect(d.sentToEngine).toBe(false);
    expect(d.nextState.tries).toBe(2);
  });
  it("only the newest code confirms; an older code fails — AUTH-BDD-0071/0012", () => {
    const s = freshState({ code: "7".repeat(LEN) }); // newest code is 7s
    const old = submitCode(s, CODE, T0 + 1000, LEN, LIMIT); // 1s = an older email's code
    expect(old.outcome).toBe("rejected");
    expect(old.outcome === "rejected" && old.reason).toBe("wrong_code");
  });
});

describe("decideResend — the 60s wait window (AUTH-BDD-0068/0692/0693)", () => {
  const issue = () => "2".repeat(LEN);
  it("inside the window → M-WAIT, the old code kept", () => {
    const s = freshState({ lastSentAt: T0 });
    const d = decideResend(s, T0 + CONFIRM_RESEND_WAIT_MS - 1000, issue);
    expect(d.outcome).toBe("wait");
    expect(d.nextState.code).toBe(CODE); // old code kept
  });
  it("one second before the window ends → still M-WAIT with seconds left", () => {
    const s = freshState({ lastSentAt: T0 });
    const d = decideResend(s, T0 + CONFIRM_RESEND_WAIT_MS - 1000, issue);
    expect(d.outcome === "wait" && d.secondsLeft).toBe(1);
  });
  it("at the window → a new code is issued, tries reset — AUTH-BDD-0693/0572", () => {
    const s = freshState({ lastSentAt: T0, tries: 4 });
    const d = decideResend(s, T0 + CONFIRM_RESEND_WAIT_MS, issue);
    expect(d.outcome).toBe("sent");
    expect(d.nextState.code).toBe("2".repeat(LEN));
    expect(d.nextState.tries).toBe(0);
    expect(d.nextState.consumed).toBe(false);
  });
  it("a resend after confirm makes no new code, shows M-CHECK-EMAIL — AUTH-BDD-0537", () => {
    const confirmed = submitCode(freshState(), CODE, T0 + 1000, LEN, LIMIT).nextState;
    const d = decideResend(confirmed, T0 + 10_000, issue);
    expect(d.outcome).toBe("already_confirmed");
    expect(d.message).toBe("M-CHECK-EMAIL");
    expect(d.nextState.code).toBe(CODE); // no new code made
  });
  it("two serialized presses → exactly one email — AUTH-BDD-0018/0088/0702", () => {
    let state = freshState({ lastSentAt: T0 - CONFIRM_RESEND_WAIT_MS }); // window already open
    const now = T0;
    let sent = 0;
    for (let i = 0; i < 20; i++) {
      const d = decideResend(state, now, issue);
      if (d.outcome === "sent") sent++;
      state = d.nextState; // first press advances lastSentAt; the rest fall in the wait window
    }
    expect(sent).toBe(1);
  });
});
