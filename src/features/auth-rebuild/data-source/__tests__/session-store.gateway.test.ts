import { describe, it, expect } from "vitest";
import { createSessionStoreGateway, type SessionRead } from "../session-store.gateway";
// isErr type guard: the app tsconfig sets `strict: false`, so `!r.ok` does not reliably narrow to the
// error member; the explicit predicate always does.
import { isErr } from "../../domain/result";

const reader = (r: SessionRead) => () => Promise.resolve(r);

describe("session-store gateway (ADR 20261208-ports-and-adapters; revocation ADR 20261106)", () => {
  it("SS-001: FAIL-SAFE — with no reader wired, verify() is cannot_verify (never revoked)", async () => {
    const g = createSessionStoreGateway();
    const r = await g.verify();
    expect(r.ok).toBe(false);
    if (isErr(r)) {
      expect(r.error.kind).toBe("cannot_verify");
      expect(r.error.retryable).toBe(true);
    }
  });

  it("SS-002: an active session verifies as active with its userId + expiry", async () => {
    const g = createSessionStoreGateway({
      read: reader({ kind: "active", userId: "u1", expiresAtMs: 1000 }),
    });
    const r = await g.verify();
    expect(r.ok).toBe(true);
    if (r.ok && r.value.kind === "active") {
      expect(r.value.userId).toBe("u1");
      expect(r.value.expiresAtMs).toBe(1000);
    }
  });

  it("SS-003: a revoked session verifies as revoked (the one branch that signs out)", async () => {
    const g = createSessionStoreGateway({ read: reader({ kind: "revoked" }) });
    const r = await g.verify();
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.kind).toBe("revoked");
  });

  it("SS-004: an unavailable read is cannot_verify, NOT revoked (no forced sign-out)", async () => {
    const g = createSessionStoreGateway({ read: reader({ kind: "unavailable" }) });
    const r = await g.verify();
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error.kind).toBe("cannot_verify");
  });

  it("SS-005: refresh never forces a sign-out — a revoked store answer stays cannot_verify", async () => {
    const g = createSessionStoreGateway({ refresh: reader({ kind: "revoked" }) });
    const r = await g.refreshIfExpiringSoon(0);
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error.kind).toBe("cannot_verify");
  });

  it("SS-006: a successful refresh returns the new expiry", async () => {
    const g = createSessionStoreGateway({
      refresh: reader({ kind: "active", userId: "u1", expiresAtMs: 5000 }),
    });
    const r = await g.refreshIfExpiringSoon(0);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.refreshed).toBe(true);
      expect(r.value.expiresAtMs).toBe(5000);
    }
  });

  const rejecting = () => Promise.reject(new Error("db unreachable"));

  it("SS-007: STRUCTURAL FAIL-SAFE — a reader that THROWS is cannot_verify, never a forced sign-out", async () => {
    // PR 05's Postgres reader does network I/O; a thrown/rejected read is its common failure mode. It must
    // map to cannot_verify exactly like a resolved `unavailable`, and never throw across the boundary.
    const g = createSessionStoreGateway({ read: rejecting });
    const r = await g.verify();
    expect(r.ok).toBe(false);
    if (isErr(r)) {
      expect(r.error.kind).toBe("cannot_verify");
      expect(r.error.retryable).toBe(true);
    }
  });

  it("SS-008: a refresher that THROWS is cannot_verify, never a forced sign-out", async () => {
    const g = createSessionStoreGateway({ refresh: rejecting });
    const r = await g.refreshIfExpiringSoon(0);
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error.kind).toBe("cannot_verify");
  });
});
