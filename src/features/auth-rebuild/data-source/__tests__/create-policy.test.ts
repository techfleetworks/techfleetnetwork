/**
 * @security create/mint policy (judge-arch PR 05a-ii F2) — executable coverage for the session-MINT path.
 *
 * The verify path is proven by the parity battery; the mint path is the other security-critical half and
 * had none. `decideCreateEdge` is the extracted mint kernel (supabase/functions/_shared/session/session-verify),
 * so these invariants are PINNED by a test rather than only by reading the handler:
 *
 *   D-44 mint-for-self — the session subject is the kernel's `userId` INPUT (the handler passes the verified
 *     GoTrue JWT subject). The kernel never sees a request body, so it cannot derive the subject from
 *     caller-controlled input. Proven here: the same proof under two different userIds mints two different
 *     subjects, and a proof carrying no identity still mints the caller's subject.
 *   replay-before-insert — a captured create proof cannot mint twice: the proof is replay-guarded BEFORE any
 *     mint params are returned, and the guard fails CLOSED (store unavailable → cannot_verify, never a mint).
 *   device self-bind — boundJkt is the proof's own jkt (the device key the proof carries).
 */
import { describe, it, expect, vi } from "vitest";
import {
  decideCreateEdge,
  type CreateSessionDeps,
  type CreateSessionInput,
  type JtiRecord,
} from "../../../../../supabase/functions/_shared/session/session-verify";
import {
  computeSessionDeadlines,
  isErr,
  type DpopProofClaims,
} from "../../../../../supabase/functions/_shared/session/session-domain";

const NOW = 1_000_000_000;
const URL = "https://www.techfleet.network/functions/v1/auth-session";
const CLOCK_SKEW = 60_000;
const PROOF_MAX_AGE = 300_000;

function validClaims(over: Partial<DpopProofClaims> = {}): DpopProofClaims {
  return {
    typ: "dpop+jwt",
    alg: "ES256",
    jkt: "device-A",
    htm: "POST",
    htu: URL,
    iat: NOW / 1000,
    jti: "jti-create-1",
    ...over,
  };
}

type RecordFn = (jti: string, expiresAtMs: number) => Promise<JtiRecord>;

function buildDeps(over: {
  claims?: DpopProofClaims | null;
  jti?: JtiRecord;
  recordSpy?: RecordFn;
}): CreateSessionDeps {
  const recordJtiIfNew: RecordFn = over.recordSpy ?? (async () => over.jti ?? "new");
  return {
    store: { recordJtiIfNew },
    dpop: {
      decodeAndVerify: async () => (over.claims === undefined ? validClaims() : over.claims),
    },
    nowMs: () => NOW,
    clockSkewMs: CLOCK_SKEW,
    proofMaxAgeMs: PROOF_MAX_AGE,
  };
}

function input(over: Partial<CreateSessionInput> = {}): CreateSessionInput {
  return {
    userId: "u-caller",
    audience: "member",
    proof: "header.payload.signature",
    method: "POST",
    url: URL,
    ...over,
  };
}

describe("@security create/mint: happy path", () => {
  it("valid proof → mint bound to the proof's device key, deadlines by audience", async () => {
    const res = await decideCreateEdge(buildDeps({}), input());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const expected = computeSessionDeadlines("member", NOW);
    expect(res.value).toEqual({
      userId: "u-caller",
      audience: "member",
      boundJkt: "device-A", // self-bind: the proof defines the device key
      issuedAtMs: NOW,
      idleExpiresAtMs: expected.idleExpiresAtMs,
      absoluteExpiresAtMs: expected.absoluteExpiresAtMs,
    });
  });

  it("admin audience → admin (shorter) deadlines, not member's", async () => {
    const res = await decideCreateEdge(buildDeps({}), input({ audience: "admin" }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const admin = computeSessionDeadlines("admin", NOW);
    const member = computeSessionDeadlines("member", NOW);
    expect(res.value.absoluteExpiresAtMs).toBe(admin.absoluteExpiresAtMs);
    expect(res.value.absoluteExpiresAtMs).toBeLessThan(member.absoluteExpiresAtMs);
  });
});

describe("@security create/mint: mint-for-self (D-44) — subject comes from the caller, never the proof", () => {
  it("the SAME proof under two different callers mints two different subjects", async () => {
    const a = await decideCreateEdge(buildDeps({}), input({ userId: "alice" }));
    const b = await decideCreateEdge(buildDeps({}), input({ userId: "bob" }));
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.value.userId).toBe("alice");
    expect(b.value.userId).toBe("bob");
  });

  it("a proof carrying no identity claim still mints the caller's subject", async () => {
    // The DPoP proof has no 'sub'/user field at all; the subject can only be the injected caller id.
    const res = await decideCreateEdge(buildDeps({}), input({ userId: "only-source-of-truth" }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.userId).toBe("only-source-of-truth");
  });
});

describe("@security create/mint: a captured proof cannot mint twice (replay-before-insert, fail closed)", () => {
  it("replayed create proof → refused dpop_replay, no mint", async () => {
    const res = await decideCreateEdge(buildDeps({ jti: "replay" }), input());
    expect(res.ok).toBe(false);
    if (isErr(res)) expect(res.error).toEqual({ kind: "refused", reason: "dpop_replay" });
  });

  it("replay store unavailable → cannot_verify (never a mint)", async () => {
    const res = await decideCreateEdge(buildDeps({ jti: "unavailable" }), input());
    expect(res.ok).toBe(false);
    if (isErr(res)) expect(res.error).toEqual({ kind: "cannot_verify" });
  });

  it("the replay guard runs BEFORE any mint and reserves the jti for the proof max-age window", async () => {
    const recordSpy = vi.fn(async () => "new" as const);
    const res = await decideCreateEdge(buildDeps({ recordSpy }), input());
    expect(res.ok).toBe(true);
    expect(recordSpy).toHaveBeenCalledOnce();
    // The jti is recorded with the proof's own jti and a TTL of now + proofMaxAge (not the session lifetime).
    expect(recordSpy).toHaveBeenCalledWith("jti-create-1", NOW + PROOF_MAX_AGE);
  });
});

describe("@security create/mint: invalid proofs are refused before the store is touched", () => {
  it("missing proof → dpop_invalid_proof, replay guard never called", async () => {
    const recordSpy = vi.fn(async () => "new" as const);
    const res = await decideCreateEdge(buildDeps({ recordSpy }), input({ proof: null }));
    expect(res.ok).toBe(false);
    if (isErr(res)) expect(res.error).toEqual({ kind: "refused", reason: "dpop_invalid_proof" });
    expect(recordSpy).not.toHaveBeenCalled();
  });

  it("undecodable proof → dpop_invalid_proof", async () => {
    const res = await decideCreateEdge(buildDeps({ claims: null }), input());
    expect(res.ok).toBe(false);
    if (isErr(res)) expect(res.error).toEqual({ kind: "refused", reason: "dpop_invalid_proof" });
  });

  it("proof bound to the wrong method (htm) → refused, no mint", async () => {
    const res = await decideCreateEdge(buildDeps({ claims: validClaims({ htm: "GET" }) }), input());
    expect(res.ok).toBe(false);
  });
});
