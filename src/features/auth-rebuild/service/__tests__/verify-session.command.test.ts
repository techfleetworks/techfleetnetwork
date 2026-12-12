import { describe, it, expect } from "vitest";
import { isErr } from "../../domain/result";
import {
  verifySession,
  type VerifySessionDeps,
  type VerifySessionInput,
} from "../verify-session.command";
import type {
  SessionLookup,
  JtiRecord,
  StoredSession,
} from "../../domain/ports/session-store.port";
import type { DpopProofClaims } from "../../domain/dpop/dpop-proof";
import { DPOP_ALG, DPOP_TYP } from "../../domain/dpop/dpop-proof";

const NOW = 1_700_000_000_000;
const LOOKUP = "11111111-2222-4333-8444-555555555555";
const SECRET = "abcdEFGH_ijklMNOP-qrst";
const REFERENCE = `${LOOKUP}.${SECRET}`;
const STORED_HASH = "f".repeat(64);
const BOUND_JKT = "boundKeyThumbprint";
const URL = "https://api.techfleet.network/auth-session/verify";

function session(over: Partial<StoredSession> = {}): StoredSession {
  return {
    lookupId: LOOKUP,
    secretSha256: STORED_HASH,
    boundJkt: BOUND_JKT,
    userId: "user-1",
    audience: "member",
    issuedAtMs: NOW - 1000,
    idleExpiresAtMs: NOW + 60_000,
    absoluteExpiresAtMs: NOW + 600_000,
    revokedAtMs: null,
    ...over,
  };
}

function claims(over: Partial<DpopProofClaims> = {}): DpopProofClaims {
  return {
    typ: DPOP_TYP,
    alg: DPOP_ALG,
    jkt: BOUND_JKT,
    htm: "POST",
    htu: URL,
    iat: Math.floor(NOW / 1000),
    jti: "jti-1",
    nonce: "nonce-1",
    ...over,
  };
}

function deps(
  over: {
    lookup?: SessionLookup;
    jti?: JtiRecord;
    decoded?: DpopProofClaims | null;
    hash?: string;
    touchIdleRejects?: boolean;
  } = {}
): VerifySessionDeps {
  return {
    store: {
      findByLookupId: async () => over.lookup ?? { kind: "found", session: session() },
      recordJtiIfNew: async () => over.jti ?? "new",
      touchIdle: async () => {
        if (over.touchIdleRejects) throw new Error("store write failed");
      },
    },
    dpop: {
      decodeAndVerify: async () => (over.decoded === undefined ? claims() : over.decoded),
      hashSecret: async () => over.hash ?? STORED_HASH,
    },
    nowMs: () => NOW,
    clockSkewMs: 30_000,
    proofMaxAgeMs: 300_000,
  };
}

function input(over: Partial<VerifySessionInput> = {}): VerifySessionInput {
  return {
    reference: REFERENCE,
    proof: "compact.dpop.proof",
    method: "POST",
    url: URL,
    requireNonce: true,
    expectedNonce: "nonce-1",
    ...over,
  };
}

describe("verifySession (ADR 20261211 / 20261118 — the BFF session+DPoP contract)", () => {
  it("VS-001: a valid, bound, fresh request is active and advances idle", async () => {
    const r = await verifySession(deps(), input());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.userId).toBe("user-1");
      expect(r.value.audience).toBe("member");
      expect(r.value.idleExpiresAtMs).toBeGreaterThan(NOW);
    }
  });

  it("VS-002: a malformed / unknown reference and a secret mismatch are all `session_unknown` (no oracle)", async () => {
    const malformed = await verifySession(deps(), input({ reference: "garbage" }));
    const notFound = await verifySession(deps({ lookup: { kind: "not_found" } }), input());
    const badSecret = await verifySession(deps({ hash: "0".repeat(64) }), input());
    for (const r of [malformed, notFound, badSecret]) {
      expect(r.ok).toBe(false);
      if (isErr(r)) expect(r.error).toEqual({ kind: "refused", reason: "session_unknown" });
    }
  });

  it("VS-003: a store that cannot be read is cannot_verify, NEVER a sign-out (ADR 20261106)", async () => {
    const r = await verifySession(deps({ lookup: { kind: "unavailable" } }), input());
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error).toEqual({ kind: "cannot_verify" });
  });

  it("VS-004: a positively revoked session is refused session_revoked", async () => {
    const r = await verifySession(
      deps({ lookup: { kind: "found", session: session({ revokedAtMs: NOW - 10 }) } }),
      input()
    );
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error).toEqual({ kind: "refused", reason: "session_revoked" });
  });

  it("VS-005: an expired session is refused session_expired", async () => {
    const r = await verifySession(
      deps({ lookup: { kind: "found", session: session({ idleExpiresAtMs: NOW - 1 }) } }),
      input()
    );
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error).toEqual({ kind: "refused", reason: "session_expired" });
  });

  it("VS-006: a missing or unverifiable proof is dpop_invalid_proof", async () => {
    const noProof = await verifySession(deps(), input({ proof: null }));
    const badProof = await verifySession(deps({ decoded: null }), input());
    for (const r of [noProof, badProof]) {
      expect(r.ok).toBe(false);
      if (isErr(r)) expect(r.error).toEqual({ kind: "refused", reason: "dpop_invalid_proof" });
    }
  });

  it("VS-007: a proof signed by a different device key is dpop_key_mismatch (threat T1)", async () => {
    const r = await verifySession(deps({ decoded: claims({ jkt: "otherDeviceKey" }) }), input());
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error).toEqual({ kind: "refused", reason: "dpop_key_mismatch" });
  });

  it("VS-008: a proof missing the fresh nonce is dpop_nonce_required", async () => {
    const r = await verifySession(deps({ decoded: claims({ nonce: "stale" }) }), input());
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error).toEqual({ kind: "refused", reason: "dpop_nonce_required" });
  });

  it("VS-009: a replayed proof (jti already seen) is dpop_replay", async () => {
    const r = await verifySession(deps({ jti: "replay" }), input());
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error).toEqual({ kind: "refused", reason: "dpop_replay" });
  });

  it("VS-010: an unreadable replay cache fails CLOSED to cannot_verify (never accepts an unknown replay)", async () => {
    const r = await verifySession(deps({ jti: "unavailable" }), input());
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error).toEqual({ kind: "cannot_verify" });
  });

  it("VS-011: a rejecting touchIdle NEVER fails an already-valid verify (no throw crosses the boundary)", async () => {
    const r = await verifySession(deps({ touchIdleRejects: true }), input());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.userId).toBe("user-1");
  });
});
