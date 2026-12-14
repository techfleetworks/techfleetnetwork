/**
 * dpop-proof — pure validation of a DPoP proof's CLAIMS (RFC 9449), for the BFF bound-key check.
 *
 * A DPoP proof is a `dpop+jwt` JWS. The crypto — verifying the signature with the embedded `jwk` and
 * computing that key's thumbprint (`jkt`) — is done by the edge adapter (`data-source/dpop-verify.gateway`)
 * because it needs WebCrypto. This module validates everything else, as PURE logic the cucumber runner can
 * load: the pinned algorithm (reject `alg: none` and key/algorithm confusion, JWT controls 5/6), the typ,
 * that `htm`/`htu` match the actual request, that `iat` is within the allowed clock skew, that `jti` is
 * present and bounded, that the server nonce is present and fresh when required, and the bound-key check
 * (the proof's computed `jkt` must equal the session's bound `jkt`, threat T1).
 *
 * Replay (has this `jti` been seen?) is a STORE decision, so it is not here — the service consults the
 * `auth_dpop_jti` cache after these claims pass and refuses `dpop_replay` on a repeat.
 *
 * Layer: domain — pure, no I/O, no framework, no request/response, no crypto.
 */
import { ok, err, type Result } from "../result";
import type { SessionRefusalReason } from "../session/session-reason";

/** The pinned proof algorithm and type (RFC 9449 + the device key is ECDSA P-256). */
export const DPOP_ALG = "ES256";
export const DPOP_TYP = "dpop+jwt";
const MAX_JTI_LEN = 128;

/**
 * The decoded proof the adapter hands in: the header's `typ`/`alg`, the `jkt` the adapter COMPUTED from
 * the embedded `jwk` (not a client-supplied value), and the payload claims. Keeping `jkt` as the computed
 * thumbprint — never a field the client can set — is what makes the bound-key check trustworthy.
 */
export interface DpopProofClaims {
  typ: unknown;
  alg: unknown;
  /** base64url SHA-256 thumbprint of the embedded public JWK, computed by the adapter. */
  jkt: string;
  htm: unknown;
  htu: unknown;
  /** NumericDate (seconds since epoch), per RFC 9449. */
  iat: unknown;
  jti: unknown;
  nonce?: unknown;
}

export interface DpopVerifyContext {
  /** The actual request method and target URI the proof must match. */
  method: string;
  url: string;
  /** The session's bound key thumbprint — the proof's computed `jkt` must equal this. */
  boundJkt: string;
  nowMs: number;
  /** Whether a fresh server nonce is required for this operation (false for the first `create` proof). */
  requireNonce: boolean;
  /** The nonce the server last issued for this session, or null if none has been issued yet. */
  expectedNonce: string | null;
  /** Allowed `iat` drift either way, from the DPoP registry settings. */
  clockSkewMs: number;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/**
 * Resolve the nonce a verify should EXPECT from the session's stored nonce state (RFC 9449 §8: a server
 * nonce has a lifetime). The stored nonce counts only if one exists AND was issued within `nonceLifetimeMs`.
 * A missing or stale nonce resolves to `null`, which — with `requireNonce` — makes `validateDpopClaims`
 * refuse `dpop_nonce_required`, so the server re-issues a fresh nonce and the client retries. Pure: the
 * freshness WINDOW is the only policy here; the nonce VALUE equality check stays in `validateDpopClaims`.
 */
export function nonceIfFresh(
  lastNonce: string | null,
  lastNonceAtMs: number | null,
  nowMs: number,
  nonceLifetimeMs: number
): string | null {
  if (lastNonce === null || lastNonceAtMs === null) return null;
  if (nowMs - lastNonceAtMs > nonceLifetimeMs) return null;
  return lastNonce;
}

/**
 * Validate the proof's claims against the request. Returns the accepted `jti` (for the replay cache) or
 * the single closed refusal reason. Checks are ordered so the most structural failure wins; each returns
 * a typed reason (never throws), so the caller reports it to the audit log and refuses the request.
 */
export function validateDpopClaims(
  claims: DpopProofClaims,
  ctx: DpopVerifyContext
): Result<{ jti: string }, SessionRefusalReason> {
  // Pinned type + algorithm. `alg: none`, `RS256`, or any mismatch is a forged/confused proof.
  if (claims.typ !== DPOP_TYP || claims.alg !== DPOP_ALG) return err("dpop_invalid_proof");
  // htm / htu must match the real request (an attacker cannot replay a proof minted for another call).
  if (claims.htm !== ctx.method) return err("dpop_invalid_proof");
  if (claims.htu !== ctx.url) return err("dpop_invalid_proof");
  // iat within the clock-skew window, in both directions (not stale, not from the future). `iat` is a
  // NumericDate (seconds, RFC 9449); compare in seconds so no raw ms-conversion literal is hardcoded here
  // (the skew duration still has its one owner, the DPoP registry settings, passed in as clockSkewMs).
  if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat))
    return err("dpop_invalid_proof");
  const nowSec = ctx.nowMs / 1000;
  const skewSec = ctx.clockSkewMs / 1000;
  if (Math.abs(nowSec - claims.iat) > skewSec) return err("dpop_invalid_proof");
  // jti present and bounded (it is the replay-cache key).
  if (!isNonEmptyString(claims.jti) || claims.jti.length > MAX_JTI_LEN)
    return err("dpop_invalid_proof");
  // Server nonce: required for every operation after the first; must equal the one the server last issued.
  if (ctx.requireNonce) {
    if (
      ctx.expectedNonce === null ||
      !isNonEmptyString(claims.nonce) ||
      claims.nonce !== ctx.expectedNonce
    ) {
      return err("dpop_nonce_required");
    }
  }
  // The bound-key check (threat T1): the proof's computed thumbprint must equal the session's bound jkt.
  if (claims.jkt !== ctx.boundJkt) return err("dpop_key_mismatch");
  return ok({ jti: claims.jti });
}
