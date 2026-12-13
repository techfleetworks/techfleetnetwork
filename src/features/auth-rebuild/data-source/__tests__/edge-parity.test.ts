/**
 * Parity test — the self-contained `auth-session` edge mirror MUST stay identical to the domain/registry
 * it copies (ADR 20261211 / 20261207). This imports BOTH sides and asserts value-for-value and
 * verdict-for-verdict equality, so any drift reds CI (the same guarantee the in-src single-source guard
 * gives, extended across the edge-isolation boundary). If this test fails, the edge and the domain have
 * diverged — fix the edge mirror (the domain/registry is the source of truth), never this test.
 */
import { describe, it, expect } from "vitest";

// Edge mirror (supabase/functions/auth-session)
import {
  EDGE_DPOP_SETTINGS,
  EDGE_SESSION_SETTINGS,
} from "../../../../../supabase/functions/auth-session/session-settings";
import * as edge from "../../../../../supabase/functions/auth-session/session-domain";

// Domain + registry originals (the source of truth)
import { AUTH_SETTINGS } from "../../domain/settings/auth-settings.registry";
import { SESSION_REFUSAL_REASONS } from "../../domain/session/session-reason";
import { parseReference, constantTimeEqual } from "../../domain/session/session-reference";
import {
  computeSessionDeadlines,
  advanceIdleDeadline,
  isExpired,
  type SessionAudience,
} from "../../domain/session/session-lifetime";
import {
  validateDpopClaims,
  type DpopProofClaims,
  type DpopVerifyContext,
} from "../../domain/dpop/dpop-proof";

describe("edge parity: settings mirror equals the registry (single source)", () => {
  it("DPoP settings match AUTH_SETTINGS.dpop", () => {
    expect(EDGE_DPOP_SETTINGS.nonceLifetimeMs).toBe(AUTH_SETTINGS.dpop.nonceLifetimeMs);
    expect(EDGE_DPOP_SETTINGS.proofClockSkewMs).toBe(AUTH_SETTINGS.dpop.proofClockSkewMs);
    expect(EDGE_DPOP_SETTINGS.proofMaxAgeMs).toBe(AUTH_SETTINGS.dpop.proofMaxAgeMs);
  });

  it("session bounds match AUTH_SETTINGS.session per audience", () => {
    for (const aud of ["member", "admin"] as const) {
      expect(EDGE_SESSION_SETTINGS[aud].idleMs).toBe(AUTH_SETTINGS.session[aud].idleMs);
      expect(EDGE_SESSION_SETTINGS[aud].absoluteMs).toBe(AUTH_SETTINGS.session[aud].absoluteMs);
    }
  });

  it("the refusal vocabulary matches the domain closed list", () => {
    expect([...edge.SESSION_REFUSAL_REASONS]).toEqual([...SESSION_REFUSAL_REASONS]);
  });
});

describe("edge parity: parseReference matches the domain", () => {
  const cases: (string | null | undefined)[] = [
    null,
    undefined,
    "",
    "no-dot",
    ".leadingdot",
    "trailingdot.",
    "a.b.c",
    "not-a-uuid.c2VjcmV0c2VjcmV0c2VjcmV0", // bad uuid
    "11111111-1111-1111-1111-111111111111.short", // secret too short
    "11111111-1111-1111-1111-111111111111.c2VjcmV0c2VjcmV0c2VjcmV0", // valid
    "11111111-1111-1111-1111-111111111111.has space in secret",
  ];
  it("agrees on ok/err and shape for every case", () => {
    for (const raw of cases) {
      const a = parseReference(raw);
      const b = edge.parseReference(raw);
      expect(b.ok).toBe(a.ok);
      if (a.ok && b.ok) expect(b.value).toEqual(a.value);
      if (!a.ok && !b.ok) expect(b.error).toEqual(a.error);
    }
  });
});

describe("edge parity: constantTimeEqual matches the domain", () => {
  const pairs: [string, string][] = [
    ["", ""],
    ["a", "a"],
    ["a", "b"],
    ["abc", "abcd"],
    ["abcd", "abc"],
    ["deadbeef", "deadbeef"],
    ["deadbeef", "deadbee0"],
  ];
  it("agrees for every pair", () => {
    for (const [a, b] of pairs) {
      expect(edge.constantTimeEqual(a, b)).toBe(constantTimeEqual(a, b));
    }
  });
});

describe("edge parity: session lifetime matches the domain", () => {
  const audiences: SessionAudience[] = ["member", "admin"];
  const issued = 1_765_000_000_000;
  it("computeSessionDeadlines agrees", () => {
    for (const aud of audiences) {
      expect(edge.computeSessionDeadlines(aud, issued)).toEqual(
        computeSessionDeadlines(aud, issued)
      );
    }
  });
  it("advanceIdleDeadline agrees (incl. the absolute cap)", () => {
    for (const aud of audiences) {
      const { absoluteExpiresAtMs } = computeSessionDeadlines(aud, issued);
      for (const now of [
        issued,
        issued + 1000,
        absoluteExpiresAtMs - 1,
        absoluteExpiresAtMs + 10_000,
      ]) {
        expect(edge.advanceIdleDeadline(aud, now, absoluteExpiresAtMs)).toBe(
          advanceIdleDeadline(aud, now, absoluteExpiresAtMs)
        );
      }
    }
  });
  it("isExpired agrees at and around each deadline", () => {
    for (const aud of audiences) {
      const d = computeSessionDeadlines(aud, issued);
      for (const now of [
        issued,
        d.idleExpiresAtMs - 1,
        d.idleExpiresAtMs,
        d.absoluteExpiresAtMs,
        d.absoluteExpiresAtMs + 1,
      ]) {
        expect(edge.isExpired(d, now)).toBe(isExpired(d, now));
      }
    }
  });
});

describe("edge parity: validateDpopClaims matches the domain across a battery", () => {
  const baseClaims: DpopProofClaims = {
    typ: "dpop+jwt",
    alg: "ES256",
    jkt: "bound-jkt-value",
    htm: "POST",
    htu: "https://www.techfleet.network/functions/v1/auth-session",
    iat: 1_000_000,
    jti: "jti-1",
    nonce: "nonce-1",
  };
  const baseCtx: DpopVerifyContext = {
    method: "POST",
    url: "https://www.techfleet.network/functions/v1/auth-session",
    boundJkt: "bound-jkt-value",
    nowMs: 1_000_000_000,
    requireNonce: true,
    expectedNonce: "nonce-1",
    clockSkewMs: 60_000,
  };

  // Each mutation targets a distinct refusal branch (or the happy path).
  const mutations: {
    label: string;
    claims?: Partial<DpopProofClaims>;
    ctx?: Partial<DpopVerifyContext>;
  }[] = [
    { label: "happy" },
    { label: "alg none", claims: { alg: "none" } },
    { label: "alg confusion RS256", claims: { alg: "RS256" } },
    { label: "wrong typ", claims: { typ: "jwt" } },
    { label: "htm mismatch", claims: { htm: "GET" } },
    { label: "htu mismatch", claims: { htu: "https://evil.example/x" } },
    { label: "iat not number", claims: { iat: "nope" } },
    { label: "iat too old", claims: { iat: 999_000 } },
    { label: "iat future", claims: { iat: 1_001_000 } },
    { label: "jti empty", claims: { jti: "" } },
    { label: "jti too long", claims: { jti: "x".repeat(129) } },
    { label: "nonce missing when required", claims: { nonce: undefined } },
    { label: "nonce stale", claims: { nonce: "old-nonce" } },
    {
      label: "nonce not required, absent ok",
      claims: { nonce: undefined },
      ctx: { requireNonce: false },
    },
    { label: "expectedNonce null when required", ctx: { expectedNonce: null } },
    { label: "key mismatch", claims: { jkt: "different-jkt" } },
  ];

  it("agrees on the Result for every mutation", () => {
    for (const m of mutations) {
      const claims = { ...baseClaims, ...m.claims };
      const ctx = { ...baseCtx, ...m.ctx };
      const a = validateDpopClaims(claims, ctx);
      const b = edge.validateDpopClaims(claims, ctx);
      expect(b.ok).toBe(a.ok);
      if (a.ok && b.ok) expect(b.value).toEqual(a.value);
      if (!a.ok && !b.ok) expect(b.error).toBe(a.error);
    }
  });
});
