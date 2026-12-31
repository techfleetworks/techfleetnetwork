import { describe, it, expect } from "vitest";
import { createAuthFlow } from "../auth-flow.machine";

describe("auth-flow machine (ADR 20261208-auth-flow-state-machine)", () => {
  it("FM-001: starts idle with the correlation id in context", () => {
    const f = createAuthFlow("corr-1");
    expect(f.state).toBe("idle");
    expect(f.context.correlationId).toBe("corr-1");
    expect(f.done).toBe(false);
  });

  it("FM-002: happy path idle → validating → submitting → setting_session → signed_in", () => {
    const f = createAuthFlow("corr-2");
    f.send({ type: "SUBMIT" });
    expect(f.state).toBe("validating");
    f.send({ type: "VALIDATED" });
    expect(f.state).toBe("submitting");
    f.send({ type: "SUBMITTED" });
    expect(f.state).toBe("setting_session");
    f.send({ type: "SESSION_SET", userId: "u9" });
    expect(f.state).toBe("signed_in");
    expect(f.context.userId).toBe("u9");
    expect(f.done).toBe(true);
  });

  it("FM-003: a captcha branch routes through awaiting_captcha", () => {
    const f = createAuthFlow("corr-3");
    f.send({ type: "SUBMIT" });
    f.send({ type: "CAPTCHA_REQUIRED" });
    expect(f.state).toBe("awaiting_captcha");
    f.send({ type: "CAPTCHA_SOLVED", token: "t" });
    expect(f.state).toBe("submitting");
  });

  it("FM-004: an MFA branch routes through awaiting_mfa with the challenge id", () => {
    const f = createAuthFlow("corr-4");
    f.send({ type: "SUBMIT" });
    f.send({ type: "VALIDATED" });
    f.send({ type: "MFA_REQUIRED", challengeId: "ch1" });
    expect(f.state).toBe("awaiting_mfa");
    expect(f.context.challengeId).toBe("ch1");
    f.send({ type: "MFA_SUBMITTED", code: "123456" });
    expect(f.state).toBe("setting_session");
  });

  it("FM-005: a FAILED event ends in the failed sink carrying the reason code", () => {
    const f = createAuthFlow("corr-5");
    f.send({ type: "SUBMIT" });
    f.send({ type: "VALIDATED" });
    f.send({ type: "FAILED", reason: "invalid_credentials" });
    expect(f.state).toBe("failed");
    expect(f.context.reason).toBe("invalid_credentials");
    expect(f.done).toBe(true);
  });

  it("FM-006: a VALIDATION_FAILED during validating fails fast with the reason", () => {
    const f = createAuthFlow("corr-6");
    f.send({ type: "SUBMIT" });
    f.send({ type: "VALIDATION_FAILED", reason: "weak_password" });
    expect(f.state).toBe("failed");
    expect(f.context.reason).toBe("weak_password");
  });
});
