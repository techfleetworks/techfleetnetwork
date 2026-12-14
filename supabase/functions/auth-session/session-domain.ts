/**
 * session-domain — a Deno-clean mirror of the PURE session/DPoP policy the self-contained `auth-session`
 * edge bundle needs (ADR 20261211 / 20261207). The domain originals live in
 * src/features/auth-rebuild/domain/** but reach `zod` transitively (the settings registry), which the edge
 * type-check cannot resolve under DENO_NO_PACKAGE_JSON=1, so the edge cannot import them.
 *
 * Each function here is a faithful copy of its domain original; the registry/domain stays the source of
 * truth and the copy is proven IDENTICAL in behaviour by the parity test
 * (src/features/auth-rebuild/data-source/__tests__/edge-parity.test.ts), which imports both and asserts
 * verdict-for-verdict equality across a battery. A drift reds CI. Pure, no I/O, no crypto — the WebCrypto
 * lives in dpop-crypto.ts; the store I/O in session-store.queries.ts.
 */
import { EDGE_SESSION_SETTINGS } from "./session-settings.ts";

// --- Result (mirror of domain/result.ts) ------------------------------------------------------------
export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };
export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });
// Narrowing guards (mirror of domain/result.ts). Required, not cosmetic: the Node tsconfig runs with
// strictNullChecks OFF (tsconfig.json), under which a raw `if (!r.ok)` does NOT narrow `r` to the error
// variant, so `r.error` fails to typecheck. These type-guards narrow explicitly, so the edge mirror
// typechecks under Node tsc (via the parity test's import) exactly as the domain does. Deno (strict) was
// already fine; this keeps BOTH checkers green.
export const isOk = <T, E>(r: Result<T, E>): r is { ok: true; value: T } => r.ok;
export const isErr = <T, E>(r: Result<T, E>): r is { ok: false; error: E } => !r.ok;

// --- Closed refusal vocabulary (mirror of domain/session/session-reason.ts) -------------------------
export const SESSION_REFUSAL_REASONS = [
  "dpop_key_mismatch",
  "dpop_replay",
  "dpop_nonce_required",
  "dpop_invalid_proof",
  "session_revoked",
  "session_expired",
  "session_unknown",
] as const;
export type SessionRefusalReason = (typeof SESSION_REFUSAL_REASONS)[number];

// --- Session reference format + constant-time compare (mirror of domain/session/session-reference.ts) -
const MIN_SECRET_LEN = 22;
const MAX_SECRET_LEN = 64;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export interface ParsedReference {
  lookupId: string;
  secret: string;
}
export type ReferenceParseError = { kind: "empty" } | { kind: "malformed" };

export function formatReference(lookupId: string, secret: string): string {
  return `${lookupId}.${secret}`;
}

export function parseReference(
  raw: string | null | undefined
): Result<ParsedReference, ReferenceParseError> {
  if (!raw) return err({ kind: "empty" });
  const dot = raw.indexOf(".");
  if (dot <= 0 || dot === raw.length - 1) return err({ kind: "malformed" });
  if (raw.indexOf(".", dot + 1) !== -1) return err({ kind: "malformed" });
  const lookupId = raw.slice(0, dot);
  const secret = raw.slice(dot + 1);
  if (!UUID_RE.test(lookupId)) return err({ kind: "malformed" });
  if (secret.length < MIN_SECRET_LEN || secret.length > MAX_SECRET_LEN)
    return err({ kind: "malformed" });
  if (!BASE64URL_RE.test(secret)) return err({ kind: "malformed" });
  return ok({ lookupId, secret });
}

export function constantTimeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

// --- Session lifetime (mirror of domain/session/session-lifetime.ts, values from EDGE_SESSION_SETTINGS) -
export type SessionAudience = "member" | "admin";
export interface SessionDeadlines {
  idleExpiresAtMs: number;
  absoluteExpiresAtMs: number;
}

function boundsFor(audience: SessionAudience): { idleMs: number; absoluteMs: number } {
  return EDGE_SESSION_SETTINGS[audience];
}

export function computeSessionDeadlines(
  audience: SessionAudience,
  issuedAtMs: number
): SessionDeadlines {
  const { idleMs, absoluteMs } = boundsFor(audience);
  return {
    idleExpiresAtMs: issuedAtMs + idleMs,
    absoluteExpiresAtMs: issuedAtMs + absoluteMs,
  };
}

export function advanceIdleDeadline(
  audience: SessionAudience,
  nowMs: number,
  absoluteExpiresAtMs: number
): number {
  const { idleMs } = boundsFor(audience);
  const candidate = nowMs + idleMs;
  return candidate > absoluteExpiresAtMs ? absoluteExpiresAtMs : candidate;
}

export function isExpired(deadlines: SessionDeadlines, nowMs: number): boolean {
  return nowMs >= deadlines.idleExpiresAtMs || nowMs >= deadlines.absoluteExpiresAtMs;
}

// --- DPoP claim rules (mirror of domain/dpop/dpop-proof.ts) ------------------------------------------
export const DPOP_ALG = "ES256";
export const DPOP_TYP = "dpop+jwt";
const MAX_JTI_LEN = 128;

export interface DpopProofClaims {
  typ: unknown;
  alg: unknown;
  jkt: string;
  htm: unknown;
  htu: unknown;
  iat: unknown;
  jti: unknown;
  nonce?: unknown;
}

export interface DpopVerifyContext {
  method: string;
  url: string;
  boundJkt: string;
  nowMs: number;
  requireNonce: boolean;
  expectedNonce: string | null;
  clockSkewMs: number;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/** Mirror of domain/dpop/dpop-proof.ts nonceIfFresh — the stored nonce counts only if fresh (RFC 9449 §8). */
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

export function validateDpopClaims(
  claims: DpopProofClaims,
  ctx: DpopVerifyContext
): Result<{ jti: string }, SessionRefusalReason> {
  if (claims.typ !== DPOP_TYP || claims.alg !== DPOP_ALG) return err("dpop_invalid_proof");
  if (claims.htm !== ctx.method) return err("dpop_invalid_proof");
  if (claims.htu !== ctx.url) return err("dpop_invalid_proof");
  if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat))
    return err("dpop_invalid_proof");
  const nowSec = ctx.nowMs / 1000;
  const skewSec = ctx.clockSkewMs / 1000;
  if (Math.abs(nowSec - claims.iat) > skewSec) return err("dpop_invalid_proof");
  if (!isNonEmptyString(claims.jti) || claims.jti.length > MAX_JTI_LEN)
    return err("dpop_invalid_proof");
  if (ctx.requireNonce) {
    if (
      ctx.expectedNonce === null ||
      !isNonEmptyString(claims.nonce) ||
      claims.nonce !== ctx.expectedNonce
    ) {
      return err("dpop_nonce_required");
    }
  }
  if (claims.jkt !== ctx.boundJkt) return err("dpop_key_mismatch");
  return ok({ jti: claims.jti });
}

// --- Cutover flag key (mirror of domain/cutover-flags.ts AUTH_CUTOVER_FLAGS.session) -----------------
/**
 * The ONE flag that gates the whole auth-session endpoint inert until the cutover flips it on. A literal
 * here (the edge cannot import src/, ADR 20261207), pinned to the domain value by the parity test so it
 * can never drift from AUTH_CUTOVER_FLAGS.session.
 */
export const AUTH_SESSION_FLAG_KEY = "auth_session";

// --- Reference cookie (mirror of domain/session/reference-cookie.ts) ---------------------------------
export const REFERENCE_COOKIE_NAME = "__Host-tfn_session";
const REQUIRED_COOKIE_ATTRS = "Path=/; Secure; HttpOnly; SameSite=Strict";

export function buildReferenceCookie(reference: string, maxAgeSeconds: number): string {
  const maxAge = Math.max(0, Math.floor(maxAgeSeconds));
  return `${REFERENCE_COOKIE_NAME}=${reference}; ${REQUIRED_COOKIE_ATTRS}; Max-Age=${maxAge}`;
}

export function clearReferenceCookie(): string {
  return `${REFERENCE_COOKIE_NAME}=; ${REQUIRED_COOKIE_ATTRS}; Max-Age=0`;
}
