// @vitest-environment node
/**
 * Unit tests for the edge WebCrypto DPoP adapter (supabase/functions/_shared/session/dpop-crypto.ts).
 *
 * The test lives under src/ (vitest's include root) and imports the edge file by relative path — the same
 * cross-boundary pattern the cucumber step defs use. It runs in the `node` environment so the global
 * WebCrypto `crypto.subtle` is the real Node implementation (jsdom does not provide subtle), exactly the
 * primitive the edge runs on. This proves the signature/jkt path and the alg:none / key-confusion refusals
 * at the vitest unit layer (comprehensive-test-strategy; owasp JWT controls 5/6).
 */
import { describe, it, expect, beforeAll } from "vitest";
import {
  decodeAndVerify,
  hashSecret,
  generateReferenceParts,
  generateNonce,
} from "../../../../../supabase/functions/_shared/session/dpop-crypto";
import {
  parseReference,
  formatReference,
} from "../../../../../supabase/functions/_shared/session/session-domain";

const enc = new TextEncoder();

function b64url(bytes: Uint8Array | ArrayBuffer): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlJson(obj: unknown): string {
  return b64url(enc.encode(JSON.stringify(obj)));
}
async function sha256b64url(input: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", enc.encode(input)));
}

/** Build a signed compact DPoP proof from a key pair + header/payload, with an optional signature override. */
async function makeProof(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  opts: { badSig?: boolean } = {}
): Promise<string> {
  const h = b64urlJson(header);
  const p = b64urlJson(payload);
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privateKey,
      enc.encode(`${h}.${p}`)
    )
  );
  if (opts.badSig) sig[0] ^= 0xff;
  return `${h}.${p}.${b64url(sig)}`;
}

describe("edge dpop-crypto: decodeAndVerify", () => {
  let keyPair: CryptoKeyPair;
  let publicJwk: JsonWebKey;
  let expectedJkt: string;
  const payload = {
    htm: "POST",
    htu: "https://www.techfleet.network/functions/v1/auth-session",
    iat: 1_765_000_000,
    jti: "jti-abc-123",
    nonce: "nonce-xyz",
  };

  beforeAll(async () => {
    keyPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    // Independent RFC 7638 thumbprint for the assertion.
    expectedJkt = await sha256b64url(
      JSON.stringify({ crv: publicJwk.crv, kty: publicJwk.kty, x: publicJwk.x, y: publicJwk.y })
    );
  });

  function header(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: { kty: "EC", crv: "P-256", x: publicJwk.x, y: publicJwk.y },
      ...extra,
    };
  }

  it("accepts a well-formed, correctly-signed proof and computes the jkt", async () => {
    const proof = await makeProof(keyPair.privateKey, header(), payload);
    const decoded = await decodeAndVerify(proof);
    expect(decoded).not.toBeNull();
    expect(decoded!.typ).toBe("dpop+jwt");
    expect(decoded!.alg).toBe("ES256");
    expect(decoded!.jkt).toBe(expectedJkt);
    expect(decoded!.htm).toBe("POST");
    expect(decoded!.htu).toBe(payload.htu);
    expect(decoded!.iat).toBe(payload.iat);
    expect(decoded!.jti).toBe("jti-abc-123");
    expect(decoded!.nonce).toBe("nonce-xyz");
  });

  it("refuses a tampered signature", async () => {
    const proof = await makeProof(keyPair.privateKey, header(), payload, { badSig: true });
    expect(await decodeAndVerify(proof)).toBeNull();
  });

  it("refuses a proof whose payload was changed after signing", async () => {
    const h = b64urlJson(header());
    const p = b64urlJson(payload);
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        keyPair.privateKey,
        enc.encode(`${h}.${p}`)
      )
    );
    const tamperedPayload = b64urlJson({ ...payload, htm: "DELETE" });
    expect(await decodeAndVerify(`${h}.${tamperedPayload}.${b64url(sig)}`)).toBeNull();
  });

  it("refuses alg:none (no signature path)", async () => {
    const proof = await makeProof(keyPair.privateKey, header({ alg: "none" }), payload);
    expect(await decodeAndVerify(proof)).toBeNull();
  });

  it("refuses an RS256-confusion header", async () => {
    const proof = await makeProof(keyPair.privateKey, header({ alg: "RS256" }), payload);
    expect(await decodeAndVerify(proof)).toBeNull();
  });

  it("refuses a wrong typ", async () => {
    const proof = await makeProof(keyPair.privateKey, header({ typ: "jwt" }), payload);
    expect(await decodeAndVerify(proof)).toBeNull();
  });

  it("refuses a header with no jwk", async () => {
    const proof = await makeProof(keyPair.privateKey, { typ: "dpop+jwt", alg: "ES256" }, payload);
    expect(await decodeAndVerify(proof)).toBeNull();
  });

  it("refuses a header jwk that carries a private key (d)", async () => {
    const privJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
    const proof = await makeProof(
      keyPair.privateKey,
      header({ jwk: { kty: "EC", crv: "P-256", x: publicJwk.x, y: publicJwk.y, d: privJwk.d } }),
      payload
    );
    expect(await decodeAndVerify(proof)).toBeNull();
  });

  it("refuses a non-P-256 curve", async () => {
    const proof = await makeProof(
      keyPair.privateKey,
      header({ jwk: { kty: "EC", crv: "P-384", x: publicJwk.x, y: publicJwk.y } }),
      payload
    );
    expect(await decodeAndVerify(proof)).toBeNull();
  });

  it("refuses a proof signed by a DIFFERENT key but claiming this jwk (signature fails)", async () => {
    const other = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    // Header advertises OUR public key, but the signature is from `other` — must not verify.
    const proof = await makeProof(other.privateKey, header(), payload);
    expect(await decodeAndVerify(proof)).toBeNull();
  });

  it("refuses structurally malformed input", async () => {
    expect(await decodeAndVerify("not-a-jwt")).toBeNull();
    expect(await decodeAndVerify("a.b")).toBeNull();
    expect(await decodeAndVerify("")).toBeNull();
    expect(await decodeAndVerify(null as unknown as string)).toBeNull();
    expect(await decodeAndVerify("@@@.@@@.@@@")).toBeNull();
  });
});

describe("edge dpop-crypto: hashSecret", () => {
  it("is SHA-256 lowercase hex (known-answer)", async () => {
    // SHA-256("abc")
    expect(await hashSecret("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });

  it("is deterministic and 64 hex chars", async () => {
    const a = await hashSecret("the-reference-secret");
    const b = await hashSecret("the-reference-secret");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("edge dpop-crypto: CSPRNG minting (generateReferenceParts / generateNonce)", () => {
  it("mints a reference the domain parser accepts, with a UUID lookupId and in-bounds secret", () => {
    const { lookupId, secret } = generateReferenceParts();
    expect(lookupId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    // 32 random bytes → 43 base64url chars, inside the domain's 22–64 secret bound.
    expect(secret.length).toBeGreaterThanOrEqual(22);
    expect(secret.length).toBeLessThanOrEqual(64);
    expect(secret).toMatch(/^[A-Za-z0-9_-]+$/);
    const parsed = parseReference(formatReference(lookupId, secret));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.lookupId).toBe(lookupId);
      expect(parsed.value.secret).toBe(secret);
    }
  });

  it("mints a distinct lookupId AND secret on every call (no fixed seed)", () => {
    const a = generateReferenceParts();
    const b = generateReferenceParts();
    expect(a.lookupId).not.toBe(b.lookupId);
    expect(a.secret).not.toBe(b.secret);
  });

  it("mints a base64url nonce inside the 128-char column bound, distinct each call", () => {
    const n1 = generateNonce();
    const n2 = generateNonce();
    expect(n1).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(n1.length).toBeGreaterThan(0);
    expect(n1.length).toBeLessThanOrEqual(128);
    expect(n1).not.toBe(n2);
  });
});
