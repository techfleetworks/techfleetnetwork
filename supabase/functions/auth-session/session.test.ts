/**
 * Co-located Deno unit test for the auth-session edge module (D-13 module coverage).
 *
 * The vitest parity battery (src/features/auth-rebuild/.../edge-parity.test.ts) proves the Deno-clean
 * MIRROR matches the domain under Node; this test exercises the same mint kernel under the ACTUAL Deno
 * runtime (the edge environment), so the security-critical create path is proven where it really runs.
 * It pins the same @security invariants as create-policy.test.ts, with no network or DB:
 *
 *   D-44 mint-for-self   — the session subject is the kernel's `userId` INPUT (the verified GoTrue JWT
 *                          subject the handler passes), never derived from the proof. Same proof + two
 *                          callers → two subjects.
 *   replay-before-insert — a captured create proof cannot mint twice; the replay guard runs BEFORE any
 *                          mint and fails CLOSED (store unavailable → cannot_verify, never a mint).
 *   device self-bind     — boundJkt is the proof's own jkt.
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  decideCreateEdge,
  type CreateSessionDeps,
  type CreateSessionInput,
  type JtiRecord,
} from "../_shared/session/session-verify.ts";
import { computeSessionDeadlines, isErr, type DpopProofClaims } from "../_shared/session/session-domain.ts";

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
  const recordJtiIfNew: RecordFn = over.recordSpy ?? (() => Promise.resolve(over.jti ?? "new"));
  return {
    store: { recordJtiIfNew },
    dpop: {
      decodeAndVerify: () =>
        Promise.resolve(over.claims === undefined ? validClaims() : over.claims),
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

Deno.test(
  "AUTH-SESSION-C01: valid proof mints a session self-bound to the proof's device key",
  async () => {
    const res = await decideCreateEdge(buildDeps({}), input());
    assertEquals(res.ok, true);
    if (!res.ok) return;
    const expected = computeSessionDeadlines("member", NOW);
    assertEquals(res.value, {
      userId: "u-caller",
      audience: "member",
      boundJkt: "device-A",
      issuedAtMs: NOW,
      idleExpiresAtMs: expected.idleExpiresAtMs,
      absoluteExpiresAtMs: expected.absoluteExpiresAtMs,
    });
  }
);

Deno.test("AUTH-SESSION-C02: admin audience gets the shorter admin deadlines", async () => {
  const res = await decideCreateEdge(buildDeps({}), input({ audience: "admin" }));
  assertEquals(res.ok, true);
  if (!res.ok) return;
  const admin = computeSessionDeadlines("admin", NOW);
  const member = computeSessionDeadlines("member", NOW);
  assertEquals(res.value.absoluteExpiresAtMs, admin.absoluteExpiresAtMs);
  assertEquals(res.value.absoluteExpiresAtMs < member.absoluteExpiresAtMs, true);
});

Deno.test(
  "AUTH-SESSION-C03: mint-for-self (D-44) — the same proof under two callers mints two subjects",
  async () => {
    const a = await decideCreateEdge(buildDeps({}), input({ userId: "alice" }));
    const b = await decideCreateEdge(buildDeps({}), input({ userId: "bob" }));
    assertEquals(a.ok && b.ok, true);
    if (!a.ok || !b.ok) return;
    assertEquals(a.value.userId, "alice");
    assertEquals(b.value.userId, "bob");
  }
);

Deno.test(
  "AUTH-SESSION-C04: a replayed create proof is refused dpop_replay with no mint",
  async () => {
    const res = await decideCreateEdge(buildDeps({ jti: "replay" }), input());
    assertEquals(res.ok, false);
    if (isErr(res)) assertEquals(res.error, { kind: "refused", reason: "dpop_replay" });
  }
);

Deno.test(
  "AUTH-SESSION-C05: replay store unavailable fails CLOSED to cannot_verify (never a mint)",
  async () => {
    const res = await decideCreateEdge(buildDeps({ jti: "unavailable" }), input());
    assertEquals(res.ok, false);
    if (isErr(res)) assertEquals(res.error, { kind: "cannot_verify" });
  }
);

Deno.test(
  "AUTH-SESSION-C06: the replay guard runs BEFORE any mint and reserves the jti for the proof-max-age window",
  async () => {
    const calls: Array<{ jti: string; ttl: number }> = [];
    const recordSpy: RecordFn = (jti, ttl) => {
      calls.push({ jti, ttl });
      return Promise.resolve("new");
    };
    const res = await decideCreateEdge(buildDeps({ recordSpy }), input());
    assertEquals(res.ok, true);
    assertEquals(calls.length, 1);
    assertEquals(calls[0], { jti: "jti-create-1", ttl: NOW + PROOF_MAX_AGE });
  }
);

Deno.test(
  "AUTH-SESSION-C07: a missing proof is refused before the replay store is touched",
  async () => {
    const calls: string[] = [];
    const recordSpy: RecordFn = (jti) => {
      calls.push(jti);
      return Promise.resolve("new");
    };
    const res = await decideCreateEdge(buildDeps({ recordSpy }), input({ proof: null }));
    assertEquals(res.ok, false);
    if (isErr(res)) assertEquals(res.error, { kind: "refused", reason: "dpop_invalid_proof" });
    assertEquals(calls.length, 0);
  }
);

Deno.test("AUTH-SESSION-C08: an undecodable proof is refused dpop_invalid_proof", async () => {
  const res = await decideCreateEdge(buildDeps({ claims: null }), input());
  assertEquals(res.ok, false);
  if (isErr(res)) assertEquals(res.error, { kind: "refused", reason: "dpop_invalid_proof" });
});
