import { describe, it, expect } from "vitest";
import { decideTabCoordination, type TabState, type TabMessage } from "../tab-coordination";

// Feature 3.3, Task 4 (D-43): cross-tab coordination is a UX layer with NO authority — the server store
// is the only source of session validity. These tests are discriminating: break the precedence or the
// strictly-newer rule and a specific case reds.

const SELF = "tab-self";
const PEER = "tab-peer";
const ACTIVE: TabState = { selfTabId: SELF, referenceVersion: 5, status: "active" };
const DEAD: TabState = { ...ACTIVE, status: "signed_out" };

describe("tab-coordination: one tab's reaction to a peer session message (Feature 3.3 / Task 4)", () => {
  it("TC-001: a peer idle sign-out signs this tab out, carrying the cause (AUTH-BDD-0332)", () => {
    const msg: TabMessage = { kind: "signed_out", origin: PEER, cause: "idle_timeout" };
    expect(decideTabCoordination(ACTIVE, msg)).toEqual({
      action: "sign_out",
      cause: "idle_timeout",
    });
  });

  it("TC-002: a peer absolute sign-out signs this tab out with the absolute cause", () => {
    const msg: TabMessage = { kind: "signed_out", origin: PEER, cause: "absolute_limit" };
    expect(decideTabCoordination(ACTIVE, msg)).toEqual({
      action: "sign_out",
      cause: "absolute_limit",
    });
  });

  it("TC-003: a tab ignores its OWN broadcast (self-echo), never acting on it", () => {
    const echo: TabMessage = { kind: "signed_out", origin: SELF, cause: "manual" };
    expect(decideTabCoordination(ACTIVE, echo)).toEqual({ action: "ignore", reason: "self_echo" });
  });

  it("TC-004: a peer refresh with a strictly newer reference is adopted (AUTH-BDD-0331 / 0352 convergence)", () => {
    const msg: TabMessage = { kind: "reference_refreshed", origin: PEER, referenceVersion: 6 };
    expect(decideTabCoordination(ACTIVE, msg)).toEqual({
      action: "adopt_reference",
      referenceVersion: 6,
    });
  });

  it("TC-005: a peer refresh with an equal or older reference is stale — not adopted, no re-race", () => {
    for (const version of [5, 4, 0]) {
      const msg: TabMessage = {
        kind: "reference_refreshed",
        origin: PEER,
        referenceVersion: version,
      };
      expect(decideTabCoordination(ACTIVE, msg), `version ${version} must be stale`).toEqual({
        action: "ignore",
        reason: "stale_reference",
      });
    }
  });

  it("TC-006: a peer 'stay signed in' closes this tab's idle warning (AUTH-BDD-0314)", () => {
    const msg: TabMessage = { kind: "stay_signed_in", origin: PEER };
    expect(decideTabCoordination(ACTIVE, msg)).toEqual({ action: "close_idle_warning" });
  });

  it("TC-007: a signed-out tab ignores EVERY peer message — the channel never revives it (no authority)", () => {
    const messages: TabMessage[] = [
      { kind: "signed_out", origin: PEER, cause: "revoked" },
      { kind: "reference_refreshed", origin: PEER, referenceVersion: 99 }, // newer, but we are dead
      { kind: "stay_signed_in", origin: PEER },
    ];
    for (const msg of messages) {
      expect(decideTabCoordination(DEAD, msg), `${msg.kind} must not revive a dead tab`).toEqual({
        action: "ignore",
        reason: "already_signed_out",
      });
    }
  });

  it("TC-008: self-echo is checked before the signed-out rule (a dead tab's own echo is self_echo)", () => {
    const echo: TabMessage = { kind: "stay_signed_in", origin: SELF };
    expect(decideTabCoordination(DEAD, echo)).toEqual({ action: "ignore", reason: "self_echo" });
  });

  it("TC-009: manual and revoked sign-out causes pass through unchanged", () => {
    for (const cause of ["manual", "revoked"] as const) {
      const msg: TabMessage = { kind: "signed_out", origin: PEER, cause };
      expect(decideTabCoordination(ACTIVE, msg)).toEqual({ action: "sign_out", cause });
    }
  });

  it("TC-010: two tabs that refreshed together converge — the older adopts, the newer ignores the older peer (AUTH-BDD-0331)", () => {
    const older: TabState = { selfTabId: "A", referenceVersion: 5, status: "active" };
    const newer: TabState = { selfTabId: "B", referenceVersion: 6, status: "active" };
    // B broadcast version 6; A (older) adopts it.
    expect(
      decideTabCoordination(older, {
        kind: "reference_refreshed",
        origin: "B",
        referenceVersion: 6,
      })
    ).toEqual({
      action: "adopt_reference",
      referenceVersion: 6,
    });
    // A broadcast version 5; B (newer) sees it as stale and does not regress.
    expect(
      decideTabCoordination(newer, {
        kind: "reference_refreshed",
        origin: "A",
        referenceVersion: 5,
      })
    ).toEqual({
      action: "ignore",
      reason: "stale_reference",
    });
  });
});
