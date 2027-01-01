/**
 * dpop-crypto — the edge WebCrypto adapter for DPoP proof verification + secret hashing (RFC 9449 / 7638).
 *
 * This is the crypto half of `DpopVerifyPort` (src/features/auth-rebuild/domain/ports/dpop-verify.port.ts):
 * it parses a compact DPoP JWS, verifies the signature with the proof's EMBEDDED public `jwk`, and computes
 * that key's thumbprint (`jkt`). The PURE claim rules (pinned alg/typ, htm/htu/iat/jti/nonce, the bound-key
 * check) run afterwards in the domain (and in this function's Deno-clean `dpop-claims.ts` mirror), so the
 * signature/crypto and the policy stay in different layers.
 *
 * Self-contained on purpose: the `auth-session` edge function deploys as an isolated Deno bundle (ADR
 * 20261207) and never imports `src/`. It uses ONLY the global WebCrypto `crypto.subtle`, which exists in
 * both Deno (where it runs) and Node 20+ (so the vitest unit suite proves this exact file, not a copy).
 *
 * Threat model (OWASP JWT controls 5/6, RFC 9449 §4.3):
 *   - alg is PINNED to ES256 and checked BEFORE any key import, so `alg: none` and RS/HS confusion are
 *     refused without touching the signature.
 *   - the embedded key is imported ONLY as an EC P-256 verify key, so a key/algorithm-confusion proof
 *     (e.g. an RSA key with a forged alg) cannot be coerced into a different verify path.
 *   - a private key in the header (`d`) is refused — the header carries a PUBLIC jwk only.
 *   - every failure returns `null` (never throws across the boundary); the command maps null to
 *     `dpop_invalid_proof`.
 */

/** The decoded proof the pure claim rules consume: header typ/alg, the COMPUTED jkt, and the payload. */
export interface DecodedDpopClaims {
  typ: unknown;
  alg: unknown;
  /** base64url SHA-256 thumbprint of the embedded public JWK, computed here — never a client-set field. */
  jkt: string;
  htm: unknown;
  htu: unknown;
  iat: unknown;
  jti: unknown;
  nonce?: unknown;
}

/** The one pinned proof algorithm (the device key is ECDSA P-256) and type (RFC 9449). */
const PINNED_ALG = "ES256";
const PINNED_TYP = "dpop+jwt";
/** A raw ES256 (P-256) JWS signature is exactly r||s = 64 bytes. */
const ES256_SIG_BYTES = 64;

function base64urlToBytes(s: string): Uint8Array {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("not base64url");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeJsonSegment(seg: string): Record<string, unknown> | null {
  try {
    const text = new TextDecoder().decode(base64urlToBytes(seg));
    const value = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Fill `byteLength` CSPRNG bytes and base64url-encode them (no padding) — the one entropy source. */
function randomBase64url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64url(bytes);
}

/**
 * Mint the two parts of a fresh opaque session reference (never a guessable value): a random UUID
 * `lookupId` (the row key, also the DB lookup path) and a 256-bit base64url `secret`. The caller stores
 * only SHA-256(secret) server-side and hands the client `formatReference(lookupId, secret)`; the raw
 * secret never persists. 32 bytes → ~43 base64url chars, inside the domain's 22–64 secret-length bound.
 */
export function generateReferenceParts(): { lookupId: string; secret: string } {
  return { lookupId: crypto.randomUUID(), secret: randomBase64url(32) };
}

/**
 * A fresh server DPoP nonce (RFC 9449 §8): 256 bits of CSPRNG entropy, base64url. Rotated on every
 * verify and handed back in the `DPoP-Nonce` response header; ~43 chars, inside the 128-char column bound.
 */
export function generateNonce(): string {
  return randomBase64url(32);
}

/** SHA-256 (lowercase hex) of the reference secret, for the constant-time verifier compare. */
export async function hashSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** RFC 7638 JWK thumbprint of an EC public key: base64url(SHA-256) over canonical {crv,kty,x,y}. */
async function ecJwkThumbprint(jwk: {
  crv: string;
  kty: string;
  x: string;
  y: string;
}): Promise<string> {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return bytesToBase64url(digest);
}

/**
 * Parse + signature-verify a compact DPoP proof and return its decoded claims WITH the computed `jkt`.
 * Returns null on any structural, algorithm, key, or signature failure (a forged or corrupt proof).
 */
export async function decodeAndVerify(proof: unknown): Promise<DecodedDpopClaims | null> {
  if (typeof proof !== "string") return null;
  const parts = proof.split(".");
  if (parts.length !== 3) return null;
  const [headerSeg, payloadSeg, signatureSeg] = parts;

  const header = decodeJsonSegment(headerSeg);
  const payload = decodeJsonSegment(payloadSeg);
  if (!header || !payload) return null;

  // Pin alg + typ BEFORE any key import: refuse alg:none and RS/HS confusion up front.
  if (header.alg !== PINNED_ALG || header.typ !== PINNED_TYP) return null;

  const jwk = header.jwk;
  if (
    !jwk ||
    typeof jwk !== "object" ||
    (jwk as Record<string, unknown>).kty !== "EC" ||
    (jwk as Record<string, unknown>).crv !== "P-256" ||
    typeof (jwk as Record<string, unknown>).x !== "string" ||
    typeof (jwk as Record<string, unknown>).y !== "string" ||
    "d" in (jwk as Record<string, unknown>) // a private key never belongs in a proof header
  ) {
    return null;
  }
  const pub = jwk as { kty: "EC"; crv: "P-256"; x: string; y: string };

  let signature: Uint8Array;
  try {
    signature = base64urlToBytes(signatureSeg);
  } catch {
    return null;
  }
  if (signature.length !== ES256_SIG_BYTES) return null;

  try {
    // Import ONLY as an EC P-256 verify key — the alg is pinned, so confusion is impossible.
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: pub.x, y: pub.y },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    const signingInput = new TextEncoder().encode(`${headerSeg}.${payloadSeg}`);
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      // base64urlToBytes yields a Uint8Array<ArrayBufferLike>; WebCrypto wants a BufferSource. The bytes
      // are ArrayBuffer-backed (never shared), so the coercion is sound (Deno's lib is stricter than tsc).
      signature as BufferSource,
      signingInput
    );
    if (!verified) return null;

    const jkt = await ecJwkThumbprint(pub);
    return {
      typ: header.typ,
      alg: header.alg,
      jkt,
      htm: payload.htm,
      htu: payload.htu,
      iat: payload.iat,
      jti: payload.jti,
      nonce: payload.nonce,
    };
  } catch {
    return null;
  }
}
