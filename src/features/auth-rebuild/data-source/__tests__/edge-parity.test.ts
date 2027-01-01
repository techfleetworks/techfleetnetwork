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
} from "../../../../../supabase/functions/_shared/session/session-settings";
import * as edge from "../../../../../supabase/functions/_shared/session/session-domain";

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
  nonceIfFresh,
  type DpopProofClaims,
  type DpopVerifyContext,
} from "../../domain/dpop/dpop-proof";
import {
  buildReferenceCookie,
  clearReferenceCookie,
  REFERENCE_COOKIE_NAME,
} from "../../domain/session/reference-cookie";
import { isOk, isErr } from "../../domain/result";
import { verifySession } from "../../service/verify-session.command";
import { verifySessionEdge } from "../../../../../supabase/functions/_shared/session/session-verify";
import { AUTH_CUTOVER_FLAGS } from "../../domain/cutover-flags";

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

  it("the edge Result guards (isOk/isErr) mirror the domain on both variants", () => {
    const good = edge.ok(1);
    const bad = edge.err("x");
    expect([edge.isOk(good), edge.isErr(good)]).toEqual([isOk(good), isErr(good)]);
    expect([edge.isOk(bad), edge.isErr(bad)]).toEqual([isOk(bad), isErr(bad)]);
    expect([edge.isOk(good), edge.isErr(bad)]).toEqual([true, true]);
  });

  it("the edge cutover flag key matches AUTH_CUTOVER_FLAGS.session (inertness gate, single source)", () => {
    expect(edge.AUTH_SESSION_FLAG_KEY).toBe(AUTH_CUTOVER_FLAGS.session);
  });
});

describe("edge parity: nonceIfFresh matches the domain", () => {
  const LIFE = AUTH_SETTINGS.dpop.nonceLifetimeMs;
  const now = 1_765_000_000_000;
  const cases: [string | null, number | null, number][] = [
    ["nonce-A", now, now], // fresh: just issued
    ["nonce-A", now - LIFE, now], // fresh: exactly at the lifetime edge
    ["nonce-A", now - LIFE - 1, now], // stale: one ms past → null
    [null, now, now], // no nonce stored → null
    ["nonce-A", null, now], // nonce but no timestamp → null
    ["nonce-A", now + 5000, now], // clock skew (issued "in the future") → still counts
  ];
  it.each(cases)("stored(%s,%s) now=%s agrees", (lastNonce, lastNonceAtMs, nowMs) => {
    expect(nonceIfFresh(lastNonce, lastNonceAtMs, nowMs, LIFE)).toBe(
      edge.nonceIfFresh(lastNonce, lastNonceAtMs, nowMs, LIFE)
    );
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
      if (isErr(a) && isErr(b)) expect(b.error).toEqual(a.error);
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
      if (isErr(a) && isErr(b)) expect(b.error).toBe(a.error);
    }
  });
});

describe("edge parity: the reference cookie builder matches the domain", () => {
  it("name and attributes agree", () => {
    expect(edge.REFERENCE_COOKIE_NAME).toBe(REFERENCE_COOKIE_NAME);
    expect(edge.buildReferenceCookie("ref-123", 3600)).toBe(buildReferenceCookie("ref-123", 3600));
    expect(edge.buildReferenceCookie("ref-123", -5)).toBe(buildReferenceCookie("ref-123", -5));
    expect(edge.clearReferenceCookie()).toBe(clearReferenceCookie());
  });
  it("the built cookie has the load-bearing __Host- attributes and no Domain", () => {
    const cookie = edge.buildReferenceCookie("ref-xyz", 3600);
    expect(cookie.startsWith("__Host-")).toBe(true);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toMatch(/Domain=/i);
  });
});

describe("edge parity: verifySessionEdge matches the domain verifySession (the 4 @security scenarios hold at edge level)", () => {
  const NOW = 1_000_000_000;
  const URL = "https://www.techfleet.network/functions/v1/auth-session";
  const LOOKUP = "11111111-1111-1111-1111-111111111111";
  const SECRET = "c2VjcmV0c2VjcmV0c2VjcmV0"; // valid base64url, >= 22 chars

  function validClaims(): DpopProofClaims {
    return {
      typ: "dpop+jwt",
      alg: "ES256",
      jkt: "jkt-1",
      htm: "POST",
      htu: URL,
      iat: NOW / 1000,
      jti: "jti-1",
      nonce: "nonce-1",
    };
  }
  function activeSession(over: Record<string, unknown> = {}) {
    return {
      lookupId: LOOKUP,
      secretSha256: SECRET, // the fake hashSecret is identity, so this matches the presented secret
      boundJkt: "jkt-1",
      userId: "u-7",
      audience: "member" as const,
      issuedAtMs: NOW - 1000,
      idleExpiresAtMs: NOW + 60_000,
      absoluteExpiresAtMs: NOW + 120_000,
      revokedAtMs: null as number | null,
      lastNonce: "nonce-1" as string | null,
      lastNonceAtMs: NOW as number | null,
      ...over,
    };
  }

  type Scn = {
    label: string;
    lookup?:
      | { kind: "found"; session: ReturnType<typeof activeSession> }
      | { kind: "not_found" }
      | { kind: "unavailable" };
    jti?: "new" | "replay" | "unavailable";
    claims?: DpopProofClaims | null;
    input?: Record<string, unknown>;
  };

  const scenarios: Scn[] = [
    { label: "happy path → active" },
    {
      label: "device-key mismatch → dpop_key_mismatch",
      claims: { ...validClaims(), jkt: "other-jkt" },
    },
    { label: "replayed proof → dpop_replay", jti: "replay" },
    {
      label: "missing nonce when required → dpop_nonce_required",
      claims: { ...validClaims(), nonce: undefined },
    },
    {
      label: "stored nonce past its lifetime → dpop_nonce_required",
      lookup: { kind: "found", session: activeSession({ lastNonceAtMs: NOW - 300_001 }) },
    },
    {
      label: "positively revoked → session_revoked",
      lookup: { kind: "found", session: activeSession({ revokedAtMs: NOW - 10 }) },
    },
    {
      label: "expired → session_expired",
      lookup: { kind: "found", session: activeSession({ idleExpiresAtMs: NOW - 1 }) },
    },
    { label: "store unavailable → cannot_verify", lookup: { kind: "unavailable" } },
    { label: "replay cache unavailable → cannot_verify", jti: "unavailable" },
    { label: "unknown reference (malformed) → session_unknown", input: { reference: "garbage" } },
    { label: "no such row → session_unknown", lookup: { kind: "not_found" } },
    {
      label: "bad secret → session_unknown",
      lookup: { kind: "found", session: activeSession({ secretSha256: "mismatch" }) },
    },
    { label: "no proof → dpop_invalid_proof", input: { proof: null } },
    { label: "undecodable proof → dpop_invalid_proof", claims: null },
  ];

  function build(s: Scn) {
    const lookup = s.lookup ?? { kind: "found" as const, session: activeSession() };
    const claims = s.claims === undefined ? validClaims() : s.claims;
    const deps = {
      store: {
        findByLookupId: async () => lookup,
        recordJtiIfNew: async () => s.jti ?? "new",
      },
      dpop: {
        decodeAndVerify: async () => claims,
        hashSecret: async (secret: string) => secret, // identity: secretSha256 compares to the raw secret
      },
      nowMs: () => NOW,
      clockSkewMs: 60_000,
      proofMaxAgeMs: 300_000,
      nonceLifetimeMs: 300_000,
    };
    const input = {
      reference: `${LOOKUP}.${SECRET}`,
      proof: "header.payload.signature",
      method: "POST",
      url: URL,
      requireNonce: true,
      ...s.input,
    };
    return { deps, input };
  }

  it("agrees on the Result for every scenario", async () => {
    for (const s of scenarios) {
      const { deps, input } = build(s);
      const a = await verifySession(deps, input);
      const b = await verifySessionEdge(deps, input);
      expect(b.ok, s.label).toBe(a.ok);
      if (a.ok && b.ok) expect(b.value, s.label).toEqual(a.value);
      if (isErr(a) && isErr(b)) expect(b.error, s.label).toEqual(a.error);
    }
  });
});
