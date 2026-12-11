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
      ...valid,
      session: { ...valid.session, warningLeadMs: SESSION_WARNING_LEAD_FLOOR_MS - 1 },
    };
    expect(authSettingsSchema.safeParse(bad).success).toBe(false);
  });

  it("ASR-005: rejects an absolute bound that does not exceed idle", () => {
    const bad = {
      ...valid,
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
        ...valid,
        session: { ...valid.session, member: { idleMs: 0, absoluteMs: 30 * DAY } },
      }).success
    ).toBe(false);
    // A genuinely fractional millisecond (not 60.5 * 1000 = 60500, which is a whole ms).
    expect(
      authSettingsSchema.safeParse({
        ...valid,
        session: { ...valid.session, warningLeadMs: 60_000.5 },
      }).success
    ).toBe(false);
  });

  it("ASR-007: rejects a warning lead not shorter than the shortest idle timeout", () => {
    const bad = {
      ...valid,
      session: { ...valid.session, warningLeadMs: 30 * MINUTE },
    };
    expect(authSettingsSchema.safeParse(bad).success).toBe(false);
  });

  it("ASR-008: rejects an unknown key at the session level (strict contract)", () => {
    expect(
      authSettingsSchema.safeParse({
        ...valid,
        session: { ...valid.session, surprise: 1 },
      }).success
    ).toBe(false);
  });

  it("ASR-009: rejects an unknown key at the ROOT level (strict contract)", () => {
    expect(authSettingsSchema.safeParse({ ...valid, surprise: 1 }).success).toBe(false);
  });

  it("ASR-010: rejects an unknown key INSIDE a member/admin bounds object (strict contract)", () => {
    expect(
      authSettingsSchema.safeParse({
        ...valid,
        session: {
          ...valid.session,
          member: { idleMs: 8 * HOUR, absoluteMs: 30 * DAY, surprise: 1 },
        },
      }).success
    ).toBe(false);
  });

  it("ASR-011: rejects an ADMIN absolute bound that does not exceed its idle (the refine fires per-audience, not only for member)", () => {
    const bad = {
      ...valid,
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
      ...valid,
      session: { ...valid.session, warningLeadMs: SESSION_WARNING_LEAD_FLOOR_MS },
    };
    expect(authSettingsSchema.safeParse(atFloor).success).toBe(true);
  });

  it("ASR-013: ACCEPTS an absolute bound exactly one ms beyond idle (proves the backstop refine is strict `>`, not `>=`)", () => {
    const justBeyond = {
      ...valid,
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
      ...valid,
      session: { ...valid.session, warningLeadMs: 30 * MINUTE - 1 },
    };
    expect(authSettingsSchema.safeParse(justUnder).success).toBe(true);
  });
});

describe("auth-settings registry — Feature 1.1 decided families (code + password)", () => {
  const valid = AUTH_SETTINGS;

  it("ASR-015: exposes the decided confirmation code length (8 digits, D-37)", () => {
    expect(AUTH_SETTINGS.code.length).toBe(8);
  });

  it("ASR-016: exposes the decided password policy (12+, four kinds, leaked check on, 72-byte cap)", () => {
    expect(AUTH_SETTINGS.password.minLength).toBe(12);
    expect(AUTH_SETTINGS.password.requireUppercase).toBe(true);
    expect(AUTH_SETTINGS.password.requireLowercase).toBe(true);
    expect(AUTH_SETTINGS.password.requireDigit).toBe(true);
    expect(AUTH_SETTINGS.password.requireSpecial).toBe(true);
    expect(AUTH_SETTINGS.password.leakedPasswordCheck).toBe(true);
    expect(AUTH_SETTINGS.password.maxBytes).toBe(72);
  });

  // Code length allowed range 6–10 (AUTH-BDD-0935: 5 and 11 must red; the boundaries 6 and 10
  // must accept, so a mutation from min(6)→min(7) or max(10)→max(9) would red these accept cases).
  it("ASR-017: rejects a code length below the allowed range (5)", () => {
    expect(
      authSettingsSchema.safeParse({ ...valid, code: { ...valid.code, length: 5 } }).success
    ).toBe(false);
  });

  it("ASR-018: rejects a code length above the allowed range (11)", () => {
    expect(
      authSettingsSchema.safeParse({ ...valid, code: { ...valid.code, length: 11 } }).success
    ).toBe(false);
  });

  it("ASR-019: ACCEPTS the inclusive code-length boundaries 6 and 10", () => {
    expect(
      authSettingsSchema.safeParse({ ...valid, code: { ...valid.code, length: 6 } }).success
    ).toBe(true);
    expect(
      authSettingsSchema.safeParse({ ...valid, code: { ...valid.code, length: 10 } }).success
    ).toBe(true);
  });

  it("ASR-020: rejects an unknown key inside code (strict contract)", () => {
    expect(
      authSettingsSchema.safeParse({ ...valid, code: { ...valid.code, surprise: 1 } }).success
    ).toBe(false);
  });

  it("ASR-021: rejects a password minLength below the sanity floor (AUTH-BDD-0935 min_password_length=0)", () => {
    expect(
      authSettingsSchema.safeParse({ ...valid, password: { ...valid.password, minLength: 0 } })
        .success
    ).toBe(false);
  });

  it("ASR-022: rejects a non-boolean leaked-password toggle (strict shape)", () => {
    expect(
      authSettingsSchema.safeParse({
        ...valid,
        // leakedPasswordCheck must be a boolean; "on" is rejected at runtime by the strict contract.
        // (No @ts-expect-error: safeParse takes `unknown`, so the mistyped field is not a compile error.)
        password: { ...valid.password, leakedPasswordCheck: "on" },
      }).success
    ).toBe(false);
  });

  it("ASR-023: rejects an unknown key inside password (strict contract)", () => {
    expect(
      authSettingsSchema.safeParse({
        ...valid,
        password: { ...valid.password, surprise: 1 },
      }).success
    ).toBe(false);
  });
});

describe("auth-settings registry — Feature 1.1 decided values (OTP lifetime, email, refresh, URLs)", () => {
  const valid = AUTH_SETTINGS;

  it("ASR-024: exposes the owner-pinned values (2026-12-09)", () => {
    expect(AUTH_SETTINGS.code.lifetimeMinutes).toBe(60);
    expect(AUTH_SETTINGS.email.sendRateLimitPerHour).toBe(100);
    expect(AUTH_SETTINGS.session.refreshReuseIntervalSeconds).toBe(30);
    expect(AUTH_SETTINGS.mainAddress).toBe("https://www.techfleet.network");
    expect(AUTH_SETTINGS.redirectAllowList).toContain("https://www.techfleet.network/**");
    expect(AUTH_SETTINGS.redirectAllowList).toHaveLength(3);
  });

  it("ASR-025: rejects a zero OTP lifetime (AUTH-BDD-0935/0937: code_lifetime_minutes=0)", () => {
    expect(
      authSettingsSchema.safeParse({ ...valid, code: { ...valid.code, lifetimeMinutes: 0 } }).success
    ).toBe(false);
  });

  it("ASR-026: rejects an email rate limit NOT above the old 2/hour (D-3)", () => {
    expect(authSettingsSchema.safeParse({ ...valid, email: { sendRateLimitPerHour: 2 } }).success).toBe(
      false
    );
  });

  it("ASR-027: ACCEPTS the minimum email rate limit of 3/hour (proves the bound is 'strictly above 2')", () => {
    expect(authSettingsSchema.safeParse({ ...valid, email: { sendRateLimitPerHour: 3 } }).success).toBe(
      true
    );
  });

  it("ASR-028: rejects a zero refresh-reuse window", () => {
    expect(
      authSettingsSchema.safeParse({
        ...valid,
        session: { ...valid.session, refreshReuseIntervalSeconds: 0 },
      }).success
    ).toBe(false);
  });

  it("ASR-029: rejects a main address that is not a URL", () => {
    expect(authSettingsSchema.safeParse({ ...valid, mainAddress: "not-a-url" }).success).toBe(false);
  });

  it("ASR-030: rejects an empty redirect allow-list (at least one entry required)", () => {
    expect(authSettingsSchema.safeParse({ ...valid, redirectAllowList: [] }).success).toBe(false);
  });

  it("ASR-031: rejects a non-https redirect entry (open-redirect guard)", () => {
    expect(
      authSettingsSchema.safeParse({ ...valid, redirectAllowList: ["http://evil.example/**"] }).success
    ).toBe(false);
  });

  it("ASR-032: rejects settings with a required family missing from the file (AUTH-BDD-0937)", () => {
    const noCode = { ...valid } as Record<string, unknown>;
    delete noCode.code;
    expect(authSettingsSchema.safeParse(noCode).success).toBe(false);

    const noEmail = { ...valid } as Record<string, unknown>;
    delete noEmail.email;
    expect(authSettingsSchema.safeParse(noEmail).success).toBe(false);
  });
});
