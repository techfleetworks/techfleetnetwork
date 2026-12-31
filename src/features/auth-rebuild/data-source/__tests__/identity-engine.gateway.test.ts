import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/edge/invokeEdge", () => ({ invokeEdge: vi.fn() }));

import { invokeEdge } from "@/lib/edge/invokeEdge";
import { EdgeInvokeError } from "@/lib/errors/AppError";
import { createIdentityEngineGateway } from "../identity-engine.gateway";
// isErr type guard: the app tsconfig sets `strict: false`, so `!r.ok` does not reliably narrow to the
// error member; the explicit predicate always does.
import { isErr } from "@/features/auth-rebuild/domain/result";

const mockInvoke = vi.mocked(invokeEdge);

/** Build an EdgeInvokeError whose cause carries the broker's typed non-2xx body (as invokeEdge throws). */
function brokerError(status: number, body: unknown): EdgeInvokeError {
  const context = { clone: () => ({ json: async () => body }) } as unknown as Response;
  return new EdgeInvokeError("auth-broker/x", "non-2xx", {
    status,
    retriable: status === 503,
    cause: { context },
  });
}

/** An EdgeInvokeError whose body is not JSON (e.g. a gateway HTML error page). */
function nonJsonError(status: number): EdgeInvokeError {
  const context = {
    clone: () => ({
      json: async () => {
        throw new Error("not json");
      },
    }),
  } as unknown as Response;
  return new EdgeInvokeError("auth-broker/x", "non-2xx", { status, retriable: false, cause: { context } });
}

const input = { email: "a@b.co", password: "pw", correlationId: "corr-123" };

describe("identity-engine gateway → broker mapping (ADR 20261208-ports-and-adapters)", () => {
  // No mockReset in beforeEach: each test fully sets the mock (mockImplementation/mockResolvedValue
  // overrides the base impl), and mockReset + a throwing async mock trips a Vitest v4 unhandled-rejection
  // quirk that mis-attributes the thrown error to the test. Setting the mock per test is sufficient.

  it("IE-001: a signed_in success maps to ok(signed_in) with the userId", async () => {
    mockInvoke.mockResolvedValue({
      ok: true,
      kind: "signed_in",
      userId: "u1",
      correlationId: "corr-123",
    } as never);
    const r = await createIdentityEngineGateway().signInWithPassword(input);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.kind).toBe("signed_in");
      if (r.value.kind === "signed_in") expect(r.value.userId).toBe("u1");
    }
  });

  it("IE-002: an mfa_required success maps to ok(mfa_required) with the challengeId", async () => {
    mockInvoke.mockResolvedValue({
      ok: true,
      kind: "mfa_required",
      challengeId: "ch1",
      correlationId: "corr-123",
    } as never);
    const r = await createIdentityEngineGateway().signInWithPassword(input);
    expect(r.ok).toBe(true);
    if (r.ok && r.value.kind === "mfa_required") expect(r.value.challengeId).toBe("ch1");
  });

  it("IE-003: a 401 invalid_credentials body maps to err(invalid_credentials)", async () => {
    mockInvoke.mockImplementation(async () => {
      throw brokerError(401, { ok: false, code: "invalid_credentials", correlationId: "corr-123" });
    });
    const r = await createIdentityEngineGateway().signInWithPassword(input);
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error.reason).toBe("invalid_credentials");
  });

  it("IE-004: a 429 rate_limited body preserves the retryAfter", async () => {
    mockInvoke.mockImplementation(async () => {
      throw brokerError(429, {
        ok: false,
        code: "rate_limited",
        retryAfter: 30,
        correlationId: "corr-123",
      });
    });
    const r = await createIdentityEngineGateway().signInWithPassword(input);
    expect(r.ok).toBe(false);
    if (isErr(r)) {
      expect(r.error.reason).toBe("rate_limited");
      expect(r.error.retryAfterSeconds).toBe(30);
    }
  });

  it("IE-005: an off-list code coerces to unexpected (closed-list guarantee)", async () => {
    mockInvoke.mockImplementation(async () => {
      throw brokerError(400, {
        ok: false,
        code: "some_new_upstream_label",
        correlationId: "corr-123",
      });
    });
    const r = await createIdentityEngineGateway().signInWithPassword(input);
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error.reason).toBe("unexpected");
  });

  it("IE-006: a 503 with a non-JSON body maps to service_unavailable (transient)", async () => {
    mockInvoke.mockImplementation(async () => {
      throw nonJsonError(503);
    });
    const r = await createIdentityEngineGateway().signInWithPassword(input);
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error.reason).toBe("service_unavailable");
  });

  it("IE-007: an unrecognized 2xx kind is a contract break → err(unexpected)", async () => {
    mockInvoke.mockResolvedValue({ ok: true, kind: "??", correlationId: "corr-123" } as never);
    const r = await createIdentityEngineGateway().signInWithPassword(input);
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error.reason).toBe("unexpected");
  });

  it("IE-008: reset-request passes the anti-enumeration kind straight through", async () => {
    mockInvoke.mockResolvedValue({
      ok: true,
      kind: "password_reset_email_sent",
      correlationId: "corr-123",
    } as never);
    const r = await createIdentityEngineGateway().requestPasswordReset({
      email: "a@b.co",
      correlationId: "corr-123",
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.kind).toBe("password_reset_email_sent");
  });
});
