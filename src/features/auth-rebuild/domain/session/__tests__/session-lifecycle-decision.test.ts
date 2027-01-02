import { describe, it, expect } from "vitest";
import { computeSessionDeadlines } from "../session-lifetime";
import { decideSessionLifecycle } from "../session-lifecycle-decision";
import { AUTH_SETTINGS } from "../../settings/auth-settings.registry";
import { REASON_CODE_MESSAGES } from "../../reason-codes/reason-codes.registry";

const T0 = 1_000_000_000_000; // a fixed issue instant (ms)
const MEMBER = computeSessionDeadlines("member", T0);
const ADMIN = computeSessionDeadlines("admin", T0);

describe("session-lifecycle-decision (member-facing idle vs absolute, Feature 3.3 / D-23 / D-72)", () => {
  it("LC-001: a session within both bounds is active with no reason code", () => {
    const d = decideSessionLifecycle(MEMBER, T0 + 60_000);
    expect(d.outcome).toBe("active");
    expect(d.reasonCode).toBeNull();
  });

  it("LC-002: idle past the 8h member bound → idle_timeout (AUTH-BDD-0327)", () => {
    const now = T0 + AUTH_SETTINGS.session.member.idleMs + 1;
    const d = decideSessionLifecycle(MEMBER, now);
    expect(d.outcome).toBe("idle_timeout");
    expect(d.reasonCode).toBe("session_idle_timeout");
  });

  it("LC-003: past the 30d member backstop → absolute_limit (AUTH-BDD-0325)", () => {
    const now = T0 + AUTH_SETTINGS.session.member.absoluteMs + 1;
    const d = decideSessionLifecycle(MEMBER, now);
    expect(d.outcome).toBe("absolute_limit");
    expect(d.reasonCode).toBe("session_absolute_limit");
  });

  it("LC-004: ABSOLUTE-FIRST — an always-active session at the absolute cap reads as absolute_limit, not idle_timeout", () => {
    // Simulate an active session whose idle was advanced and clamped to the absolute backstop.
    const atCap = {
      idleExpiresAtMs: MEMBER.absoluteExpiresAtMs,
      absoluteExpiresAtMs: MEMBER.absoluteExpiresAtMs,
    };
    const d = decideSessionLifecycle(atCap, MEMBER.absoluteExpiresAtMs);
    expect(d.outcome).toBe("absolute_limit");
    expect(d.reasonCode).toBe("session_absolute_limit");
  });

  it("LC-005: idle-past-close counts on the server clock — a returning member past their idle budget is signed out (AUTH-BDD-0323)", () => {
    // Member closed the tab with 10 minutes of idle left; the server idle deadline is fixed.
    const idleLeftMs = 10 * 60_000;
    const closedAt = MEMBER.idleExpiresAtMs - idleLeftMs;
    const returnedAt = closedAt + idleLeftMs + 1; // more than 10 minutes later
    const d = decideSessionLifecycle(MEMBER, returnedAt);
    expect(d.outcome).toBe("idle_timeout");
    expect(d.reasonCode).toBe("session_idle_timeout");
  });

  it("LC-006: admin uses the tighter 30-min idle bound (AUTH-BDD-0338)", () => {
    const withinMember = decideSessionLifecycle(
      MEMBER,
      T0 + AUTH_SETTINGS.session.admin.idleMs + 1
    );
    const admin = decideSessionLifecycle(ADMIN, T0 + AUTH_SETTINGS.session.admin.idleMs + 1);
    expect(withinMember.outcome).toBe("active"); // a member is still fine 30 min in
    expect(admin.outcome).toBe("idle_timeout"); // an admin is not
  });

  it("LC-007: the exact idle instant is terminal (>= boundary, not >)", () => {
    expect(decideSessionLifecycle(MEMBER, MEMBER.idleExpiresAtMs - 1).outcome).toBe("active");
    expect(decideSessionLifecycle(MEMBER, MEMBER.idleExpiresAtMs).outcome).toBe("idle_timeout");
  });

  it("LC-008: both reason codes are members of the owner-reviewed registry and carry a message", () => {
    expect(REASON_CODE_MESSAGES.session_idle_timeout).toMatch(/\S/);
    expect(REASON_CODE_MESSAGES.session_absolute_limit).toMatch(/\S/);
  });
});
