import { describe, it, expect } from "vitest";
import {
  authActivityRequestSchema,
  toAuthActivityRequest,
  AUTH_ACTIVITY_FLOWS,
  AUTH_ACTIVITY_OUTCOMES,
} from "../auth-activity.schema";

describe("auth-activity domain contract (Feature 1.14 foundation)", () => {
  it("AAL-001: accepts a well-formed minimal event", () => {
    const r = authActivityRequestSchema.safeParse({ flow: "sign_in", event: "started" });
    expect(r.success).toBe(true);
  });

  it("AAL-002: is closed (.strict) — an unknown/secret-looking field is rejected", () => {
    const r = authActivityRequestSchema.safeParse({
      flow: "sign_in",
      event: "submitted",
      password: "hunter2",
    });
    expect(r.success).toBe(false);
  });

  it("AAL-003: rejects an off-list flow", () => {
    expect(
      authActivityRequestSchema.safeParse({ flow: "not_a_flow", event: "x" }).success
    ).toBe(false);
  });

  it("AAL-004: rejects an off-list reason code (ties to the Feature 1.9 closed list)", () => {
    expect(
      authActivityRequestSchema.safeParse({
        flow: "sign_in",
        event: "x",
        reason_code: "totally_made_up",
      }).success
    ).toBe(false);
    // a real closed-list code passes
    expect(
      authActivityRequestSchema.safeParse({
        flow: "sign_in",
        event: "x",
        reason_code: "invalid_credentials",
      }).success
    ).toBe(true);
  });

  it("AAL-005: rejects an off-list cause tag", () => {
    expect(
      authActivityRequestSchema.safeParse({ flow: "sign_in", event: "x", cause: "aliens" }).success
    ).toBe(false);
  });

  it("AAL-006: rejects a client-supplied request_id (correlation id is server-owned)", () => {
    expect(
      authActivityRequestSchema.safeParse({
        flow: "sign_in",
        event: "x",
        request_id: "client-chosen",
      }).success
    ).toBe(false);
  });

  it("AAL-007: toAuthActivityRequest drops unset fields (no undefined leakage, no raw bag)", () => {
    const wire = toAuthActivityRequest({
      flow: "sign_in",
      event: "submitted",
      outcome: "failure",
      reasonCode: "invalid_credentials",
      cause: "person",
    });
    expect(Object.keys(wire).sort()).toEqual([
      "cause",
      "event",
      "flow",
      "outcome",
      "reason_code",
    ]);
    // and it satisfies its own contract
    expect(authActivityRequestSchema.safeParse(wire).success).toBe(true);
  });

  it("AAL-008: maps camel fields to the snake wire keys", () => {
    const wire = toAuthActivityRequest({
      flow: "password_reset_confirm",
      event: "submitted",
      fromState: "entering",
      toState: "checking",
      upstreamCode: "otp_expired",
      email: "User@Example.com",
    });
    expect(wire.from_state).toBe("entering");
    expect(wire.to_state).toBe("checking");
    expect(wire.upstream_code).toBe("otp_expired");
    expect(wire.email).toBe("User@Example.com");
  });

  it("AAL-010: the contract has no client-settable actor (identity is server-derived)", () => {
    // A client-supplied actor is rejected by .strict() — the edge derives it from the verified JWT.
    expect(
      authActivityRequestSchema.safeParse({
        flow: "sign_in",
        event: "x",
        actor: "00000000-0000-0000-0000-000000000000",
      }).success
    ).toBe(false);
  });

  it("AAL-011: a free-text field cannot carry a raw email (value pattern blocks PII)", () => {
    expect(
      authActivityRequestSchema.safeParse({
        flow: "sign_in",
        event: "x",
        step: "user@example.com",
      }).success
    ).toBe(false);
  });

  it("AAL-009: exposes the flow and outcome vocabularies for callers and the edge allowlist", () => {
    expect(AUTH_ACTIVITY_FLOWS).toContain("sign_in");
    expect(AUTH_ACTIVITY_OUTCOMES).toEqual(["start", "success", "failure"]);
  });
});
