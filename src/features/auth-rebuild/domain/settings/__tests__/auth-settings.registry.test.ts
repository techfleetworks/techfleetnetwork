import { describe, it, expect } from "vitest";
import { AUTH_SETTINGS } from "../auth-settings.registry";
import { authSettingsSchema, SESSION_WARNING_LEAD_FLOOR_MS } from "../auth-settings.schema";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("auth-settings registry (D-72 session values)", () => {
  it("ASR-001: exposes the decided D-72 session values exactly", () => {
    expect(AUTH_SETTINGS.session.member.idleMs).toBe(8 * HOUR);
    expect(AUTH_SETTINGS.session.member.absoluteMs).toBe(30 * DAY);
    expect(AUTH_SETTINGS.session.admin.idleMs).toBe(30 * MINUTE);
    expect(AUTH_SETTINGS.session.admin.absoluteMs).toBe(8 * HOUR);
    expect(AUTH_SETTINGS.session.warningLeadMs).toBe(60 * SECOND);
  });

  it("ASR-002: is deeply frozen so no consumer can mutate a shared setting", () => {
    expect(Object.isFrozen(AUTH_SETTINGS)).toBe(true);
    expect(() => {
      // @ts-expect-error — mutating a frozen setting must not compile or run
      AUTH_SETTINGS.session.member.idleMs = 1;
    }).toThrow();
  });

  it("ASR-003: the registry satisfies its own contract (parse does not throw)", () => {
    expect(() => authSettingsSchema.parse(AUTH_SETTINGS)).not.toThrow();
  });
});

describe("auth-settings schema (the single contract, D-71)", () => {
  const valid = AUTH_SETTINGS;

  it("ASR-004: rejects a warning lead below the WCAG floor", () => {
    const bad = {
      session: { ...valid.session, warningLeadMs: SESSION_WARNING_LEAD_FLOOR_MS - 1 },
    };
    expect(authSettingsSchema.safeParse(bad).success).toBe(false);
  });

  it("ASR-005: rejects an absolute bound that does not exceed idle", () => {
    const bad = {
      session: {
        ...valid.session,
        member: { idleMs: 8 * HOUR, absoluteMs: 8 * HOUR },
      },
    };
    expect(authSettingsSchema.safeParse(bad).success).toBe(false);
  });

  it("ASR-006: rejects a non-positive or non-integer duration", () => {
    expect(
      authSettingsSchema.safeParse({
        session: { ...valid.session, member: { idleMs: 0, absoluteMs: 30 * DAY } },
      }).success
    ).toBe(false);
    // A genuinely fractional millisecond (not 60.5 * 1000 = 60500, which is a whole ms).
    expect(
      authSettingsSchema.safeParse({
        session: { ...valid.session, warningLeadMs: 60_000.5 },
      }).success
    ).toBe(false);
  });

  it("ASR-007: rejects a warning lead not shorter than the shortest idle timeout", () => {
    const bad = {
      session: { ...valid.session, warningLeadMs: 30 * MINUTE },
    };
    expect(authSettingsSchema.safeParse(bad).success).toBe(false);
  });

  it("ASR-008: rejects an unknown key at the session level (strict contract)", () => {
    expect(
      authSettingsSchema.safeParse({
        session: { ...valid.session, surprise: 1 },
      }).success
    ).toBe(false);
  });

  it("ASR-009: rejects an unknown key at the ROOT level (strict contract)", () => {
    expect(authSettingsSchema.safeParse({ session: valid.session, surprise: 1 }).success).toBe(
      false
    );
  });

  it("ASR-010: rejects an unknown key INSIDE a member/admin bounds object (strict contract)", () => {
    expect(
      authSettingsSchema.safeParse({
        session: {
          ...valid.session,
          member: { idleMs: 8 * HOUR, absoluteMs: 30 * DAY, surprise: 1 },
        },
      }).success
    ).toBe(false);
  });

  it("ASR-011: rejects an ADMIN absolute bound that does not exceed its idle (the refine fires per-audience, not only for member)", () => {
    const bad = {
      session: {
        ...valid.session,
        admin: { idleMs: 30 * MINUTE, absoluteMs: 30 * MINUTE },
      },
    };
    expect(authSettingsSchema.safeParse(bad).success).toBe(false);
  });

  // Boundary ACCEPT cases — these pin each threshold to EXACTLY where the contract claims it is.
  // Without them a mutation from `>=`→`>` (floor) or `>`→`>=` (backstop) would pass the reject-only
  // tests above while silently moving the boundary. The accept side makes the boundary discriminating.

  it("ASR-012: ACCEPTS a warning lead exactly AT the WCAG floor (proves the floor is inclusive)", () => {
    const atFloor = {
      session: { ...valid.session, warningLeadMs: SESSION_WARNING_LEAD_FLOOR_MS },
    };
    expect(authSettingsSchema.safeParse(atFloor).success).toBe(true);
  });

  it("ASR-013: ACCEPTS an absolute bound exactly one ms beyond idle (proves the backstop refine is strict `>`, not `>=`)", () => {
    const justBeyond = {
      session: {
        ...valid.session,
        member: { idleMs: 8 * HOUR, absoluteMs: 8 * HOUR + 1 },
      },
    };
    expect(authSettingsSchema.safeParse(justBeyond).success).toBe(true);
  });

  it("ASR-014: ACCEPTS a warning lead exactly one ms below the shortest idle (proves that refine is strict `<`, not `<=`)", () => {
    // shortest idle is admin idle (30 min); warningLead = that - 1 ms must still parse.
    const justUnder = {
      session: { ...valid.session, warningLeadMs: 30 * MINUTE - 1 },
    };
    expect(authSettingsSchema.safeParse(justUnder).success).toBe(true);
  });
});
