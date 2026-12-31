/**
 * reference-cookie — builds the Set-Cookie header for the opaque session reference
 * (ADR 20261118 / 20261211). The reference lives ONLY here, so page script can never read it:
 *
 *   - `__Host-` prefix — the browser enforces Secure + Path=/ + NO Domain, so the cookie is bound to the
 *     exact origin and cannot be set for a parent domain (OWASP Session Management controls 5–8).
 *   - `HttpOnly` — `document.cookie` cannot read it (blocks the XSS header/cookie-read threat T5).
 *   - `Secure` — sent only over HTTPS.
 *   - `SameSite=Strict` — not sent on cross-site requests (defense in depth with the Realtime origin check).
 *
 * This is a PURE string builder (no `Response`, no framework), so the attributes are unit-testable and the
 * edge function cannot accidentally drop one. The edge composes the returned value into its `Response`.
 *
 * Layer: domain — pure, no I/O, no framework, no request/response object.
 */

/** The single cookie name for the session reference. `__Host-` prefix is load-bearing (see file header). */
export const REFERENCE_COOKIE_NAME = "__Host-tfn_session";

const REQUIRED_ATTRS = "Path=/; Secure; HttpOnly; SameSite=Strict";

/**
 * Build the Set-Cookie value that stores a reference, expiring in `maxAgeSeconds` (the session's absolute
 * lifetime). `maxAgeSeconds` is floored to a non-negative integer.
 */
export function buildReferenceCookie(reference: string, maxAgeSeconds: number): string {
  const maxAge = Math.max(0, Math.floor(maxAgeSeconds));
  return `${REFERENCE_COOKIE_NAME}=${reference}; ${REQUIRED_ATTRS}; Max-Age=${maxAge}`;
}

/** Build the Set-Cookie value that clears the reference (on revoke / sign-out). */
export function clearReferenceCookie(): string {
  return `${REFERENCE_COOKIE_NAME}=; ${REQUIRED_ATTRS}; Max-Age=0`;
}
