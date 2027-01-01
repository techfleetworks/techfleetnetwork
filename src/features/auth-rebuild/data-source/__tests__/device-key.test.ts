// @vitest-environment node
/**
 * device-key — the CLIENT DPoP signer, proven against the EDGE verifier in one suite (the cross-test the
 * PR 05 plan requires: client-computed `jkt` === edge-computed `jkt`, and a proof this file mints is
 * ACCEPTED by supabase/functions/_shared/session/dpop-crypto.ts `decodeAndVerify`, byte-for-byte).
 *
 * Node env for a real `crypto.subtle` + `crypto.randomUUID` (jsdom's is a stub). IndexedDB is NOT exercised
 * here — `loadOrCreateDeviceKey` is the browser-only seam whose storage behaviour is proven by the P2
 * prototype across engines; this suite proves the pure signing/thumbprint logic that must agree with the edge.
 */
import { describe, it, expect } from "vitest";
import { buildDpopProof, computeJkt, type DeviceKey } from "../device-key";
import { decodeAndVerify } from "../../../../../supabase/functions/_shared/session/dpop-crypto";

async function freshDeviceKey(): Promise<DeviceKey> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    privateKey: pair.privateKey,
    publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
  };
}

const REQ = {
  method: "POST",
  url: "https://app.techfleet.org/auth-session",
  nowMs: 1_765_000_000_000,
};

describe("device-key ⇄ edge verifier parity", () => {
  it("a proof the client mints is accepted by the edge verifier", async () => {
    const key = await freshDeviceKey();
    const proof = await buildDpopProof(key, REQ);
    const decoded = await decodeAndVerify(proof);
    expect(decoded).not.toBeNull();
    expect(decoded!.typ).toBe("dpop+jwt");
    expect(decoded!.alg).toBe("ES256");
    expect(decoded!.htm).toBe("POST");
    expect(decoded!.htu).toBe(REQ.url);
    expect(decoded!.iat).toBe(Math.floor(REQ.nowMs / 1000));
    expect(typeof decoded!.jti).toBe("string");
  });

  it("the client jkt equals the jkt the edge computes from the same proof (bound-key check)", async () => {
    const key = await freshDeviceKey();
    const clientJkt = await computeJkt(key.publicJwk);
    const decoded = await decodeAndVerify(await buildDpopProof(key, REQ));
    expect(decoded!.jkt).toBe(clientJkt);
  });

  it("includes the server nonce in the proof when one is supplied, and omits it otherwise", async () => {
    const key = await freshDeviceKey();
    const withNonce = await decodeAndVerify(await buildDpopProof(key, { ...REQ, nonce: "n-123" }));
    expect(withNonce!.nonce).toBe("n-123");
    const withoutNonce = await decodeAndVerify(await buildDpopProof(key, { ...REQ, nonce: null }));
    expect(withoutNonce!.nonce).toBeUndefined();
  });

  it("each proof carries a unique jti (replay-cache key)", async () => {
    const key = await freshDeviceKey();
    const a = await decodeAndVerify(await buildDpopProof(key, REQ));
    const b = await decodeAndVerify(await buildDpopProof(key, REQ));
    expect(a!.jti).not.toBe(b!.jti);
  });

  it("a tampered proof is rejected by the edge verifier (signature binds the claims)", async () => {
    const key = await freshDeviceKey();
    const proof = await buildDpopProof(key, REQ);
    const [h, p, s] = proof.split(".");
    // Flip one base64url char in the payload: the signature no longer matches the signing input.
    const tamperedChar = p[0] === "A" ? "B" : "A";
    const tampered = `${h}.${tamperedChar}${p.slice(1)}.${s}`;
    expect(await decodeAndVerify(tampered)).toBeNull();
  });

  it("computeJkt refuses a non-EC-P-256 public JWK", async () => {
    await expect(computeJkt({ kty: "RSA", n: "x", e: "AQAB" } as JsonWebKey)).rejects.toThrow();
  });
});
