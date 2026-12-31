import { describe, it, expect } from "vitest";
import { computeSessionDeadlines, advanceIdleDeadline, isExpired } from "../session-lifetime";
import { AUTH_SETTINGS } from "../../settings/auth-settings.registry";

const T0 = 1_000_000_000_000; // a fixed issue instant (ms)

describe("session-lifetime (consumes the one TTL owner, D-72 / ADR-0049)", () => {
  it("SL-001: member deadlines come from the registry (8 h idle / 30 d absolute), not a local constant", () => {
    const d = computeSessionDeadlines("member", T0);
    expect(d.idleExpiresAtMs).toBe(T0 + AUTH_SETTINGS.session.member.idleMs);
    expect(d.absoluteExpiresAtMs).toBe(T0 + AUTH_SETTINGS.session.member.absoluteMs);
    expect(d.absoluteExpiresAtMs).toBeGreaterThan(d.idleExpiresAtMs);
  });

  it("SL-002: admin deadlines come from the registry (30 min idle / 8 h absolute)", () => {
    const d = computeSessionDeadlines("admin", T0);
    expect(d.idleExpiresAtMs).toBe(T0 + AUTH_SETTINGS.session.admin.idleMs);
    expect(d.absoluteExpiresAtMs).toBe(T0 + AUTH_SETTINGS.session.admin.absoluteMs);
  });

  it("SL-003: advancing idle never exceeds the absolute backstop", () => {
    const d = computeSessionDeadlines("admin", T0);
    // Near the absolute deadline, advancing idle is clamped to absolute (idle cannot outlive absolute).
    const nearAbsolute = d.absoluteExpiresAtMs - 1_000;
    const advanced = advanceIdleDeadline("admin", nearAbsolute, d.absoluteExpiresAtMs);
    expect(advanced).toBe(d.absoluteExpiresAtMs);
    // Early in the session, advancing idle moves it forward by the idle window.
    const early = advanceIdleDeadline("admin", T0 + 60_000, d.absoluteExpiresAtMs);
    expect(early).toBe(T0 + 60_000 + AUTH_SETTINGS.session.admin.idleMs);
  });

  it("SL-004: isExpired fires at or past either deadline", () => {
    const d = computeSessionDeadlines("member", T0);
    expect(isExpired(d, T0)).toBe(false);
    expect(isExpired(d, d.idleExpiresAtMs)).toBe(true); // idle reached
    expect(isExpired({ idleExpiresAtMs: T0 + 10, absoluteExpiresAtMs: T0 + 5 }, T0 + 6)).toBe(true); // absolute reached first
  });
});
