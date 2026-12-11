import { describe, it, expect } from "vitest";
import { isErr } from "../../result";
import {
  validateDpopClaims,
  DPOP_ALG,
  DPOP_TYP,
  type DpopProofClaims,
  type DpopVerifyContext,
} from "../dpop-proof";

const BOUND_JKT = "boundThumbprintABC";
const NOW = 1_700_000_000_000; // ms
const IAT = Math.floor(NOW / 1000); // seconds

function claims(over: Partial<DpopProofClaims> = {}): DpopProofClaims {
  return {
    typ: DPOP_TYP,
    alg: DPOP_ALG,
    jkt: BOUND_JKT,
    htm: "POST",
    htu: "https://api.techfleet.network/auth-session/verify",
    iat: IAT,
    jti: "jti-unique-1",
    nonce: "server-nonce-1",
    ...over,
  };
}

function ctx(over: Partial<DpopVerifyContext> = {}): DpopVerifyContext {
  return {
    method: "POST",
    url: "https://api.techfleet.network/auth-session/verify",
    boundJkt: BOUND_JKT,
    nowMs: NOW,
    requireNonce: true,
    expectedNonce: "server-nonce-1",
    clockSkewMs: 30_000,
    ...over,
  };
}

describe("validateDpopClaims (RFC 9449, ADR 20261118)", () => {
  it("DP-001: a well-formed, bound, fresh proof is accepted and returns its jti", () => {
    const r = validateDpopClaims(claims(), ctx());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.jti).toBe("jti-unique-1");
  });

  it("DP-002: alg:none and algorithm confusion are refused (dpop_invalid_proof)", () => {
    for (const alg of ["none", "RS256", "HS256", "ES384", ""]) {
      const r = validateDpopClaims(claims({ alg }), ctx());
      expect(r.ok, alg).toBe(false);
      if (isErr(r)) expect(r.error).toBe("dpop_invalid_proof");
    }
  });

  it("DP-003: wrong typ is refused", () => {
    const r = validateDpopClaims(claims({ typ: "jwt" }), ctx());
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error).toBe("dpop_invalid_proof");
  });

  it("DP-004: htm/htu mismatch (proof minted for another call) is refused", () => {
    expect(validateDpopClaims(claims({ htm: "GET" }), ctx()).ok).toBe(false);
    expect(validateDpopClaims(claims({ htu: "https://evil.example/data" }), ctx()).ok).toBe(false);
  });

  it("DP-005: iat outside the clock-skew window (stale or future) is refused", () => {
    expect(validateDpopClaims(claims({ iat: IAT - 60 }), ctx()).ok).toBe(false); // 60s stale, skew 30s
    expect(validateDpopClaims(claims({ iat: IAT + 60 }), ctx()).ok).toBe(false); // 60s future
    expect(validateDpopClaims(claims({ iat: "nope" }), ctx()).ok).toBe(false); // non-numeric
    expect(validateDpopClaims(claims({ iat: IAT - 20 }), ctx()).ok).toBe(true); // within skew
  });

  it("DP-006: a missing/short/oversized jti is refused", () => {
    expect(validateDpopClaims(claims({ jti: "" }), ctx()).ok).toBe(false);
    expect(validateDpopClaims(claims({ jti: 123 }), ctx()).ok).toBe(false);
    expect(validateDpopClaims(claims({ jti: "x".repeat(129) }), ctx()).ok).toBe(false);
  });

  it("DP-007: when a nonce is required, an absent or stale nonce is dpop_nonce_required", () => {
    expect(validateDpopClaims(claims({ nonce: undefined }), ctx()).ok).toBe(false);
    const stale = validateDpopClaims(claims({ nonce: "old-nonce" }), ctx());
    expect(stale.ok).toBe(false);
    if (isErr(stale)) expect(stale.error).toBe("dpop_nonce_required");
    const noneIssued = validateDpopClaims(claims(), ctx({ expectedNonce: null }));
    expect(noneIssued.ok).toBe(false);
    if (isErr(noneIssued)) expect(noneIssued.error).toBe("dpop_nonce_required");
  });

  it("DP-008: the first create proof (requireNonce false) is accepted without a nonce", () => {
    const r = validateDpopClaims(
      claims({ nonce: undefined }),
      ctx({ requireNonce: false, expectedNonce: null })
    );
    expect(r.ok).toBe(true);
  });

  it("DP-009: a proof signed by a different device key is dpop_key_mismatch (threat T1)", () => {
    const r = validateDpopClaims(claims({ jkt: "someOtherDeviceKey" }), ctx());
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error).toBe("dpop_key_mismatch");
  });

  it("DP-010: a structural failure wins over the key-mismatch check (ordering)", () => {
    // Both the algorithm and the key are wrong; the structural (alg) refusal is reported first.
    const r = validateDpopClaims(claims({ alg: "none", jkt: "wrong" }), ctx());
    expect(r.ok).toBe(false);
    if (isErr(r)) expect(r.error).toBe("dpop_invalid_proof");
  });
});
