/**
 * session-reference — the opaque session reference the browser holds in the __Host- cookie
 * (ADR 20261211-auth-rebuild-session-store, D-43). Format: "<lookupId>.<secret>".
 *
 *   - lookupId — a random UUID, the non-secret half; the primary key of `auth_sessions`. Used to fetch
 *     the row. Unguessable, so it also gates the (hashed) secret comparison.
 *   - secret   — a 128-bit CSPRNG value, base64url (no padding). The server stores only its SHA-256 hash
 *     (verifier split, OWASP Session Management control 4), so a read of the store cannot replay a session.
 *
 * This module is PURE: it owns the FORMAT and the constant-time hash comparison only. Generating the
 * secret (CSPRNG) and hashing it (SHA-256) are crypto, so they live in the edge adapter; this module
 * never imports crypto, so the cucumber step-def runner can load it directly.
 *
 * Layer: domain — pure values, no I/O, no framework, no request/response.
 */
import { ok, err, type Result } from "../result";

/** A base64url secret of at least this many chars (128 bits -> 22 base64url chars, no padding). */
const MIN_SECRET_LEN = 22;
const MAX_SECRET_LEN = 64; // guards against an unbounded cookie value
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export interface ParsedReference {
  lookupId: string;
  secret: string;
}

/** Why a presented reference string is not a well-formed reference (not why it failed to verify). */
export type ReferenceParseError = { kind: "empty" } | { kind: "malformed" };

/** Build the reference string the cookie carries. The caller supplies a validated lookupId + secret. */
export function formatReference(lookupId: string, secret: string): string {
  return `${lookupId}.${secret}`;
}

/**
 * Parse and shape-validate a reference string. A malformed string is refused here, before any store
 * lookup, so the edge never queries on garbage. This proves nothing about whether the session is valid.
 */
export function parseReference(
  raw: string | null | undefined
): Result<ParsedReference, ReferenceParseError> {
  if (!raw) return err({ kind: "empty" });
  const dot = raw.indexOf(".");
  if (dot <= 0 || dot === raw.length - 1) return err({ kind: "malformed" });
  // Exactly one separator: neither half may contain a '.' (UUID and base64url never do).
  if (raw.indexOf(".", dot + 1) !== -1) return err({ kind: "malformed" });
  const lookupId = raw.slice(0, dot);
  const secret = raw.slice(dot + 1);
  if (!UUID_RE.test(lookupId)) return err({ kind: "malformed" });
  if (secret.length < MIN_SECRET_LEN || secret.length > MAX_SECRET_LEN)
    return err({ kind: "malformed" });
  if (!BASE64URL_RE.test(secret)) return err({ kind: "malformed" });
  return ok({ lookupId, secret });
}

/**
 * Constant-time equality of two strings. Used by the edge adapter to compare the presented secret's
 * SHA-256 against the stored hash WITHOUT leaking, through timing, how many leading characters matched
 * (OWASP Session Management control 4). Length is compared in a way that still walks the longer string,
 * so a length difference does not short-circuit to a faster path. A naive `a === b` is NOT used.
 */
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
