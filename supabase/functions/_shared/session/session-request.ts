/**
 * session-request — the shared edge helpers for turning an HTTP request into a session-verify call and
 * classifying its outcome. ONE definition, imported by every BFF edge function that must verify a
 * device-bound session (auth-session, auth-data), so the verify WIRING and the fail-safe classification
 * cannot drift between endpoints — the same single-source discipline the parity test gives the policy.
 *
 * No Response is built here: each endpoint shapes its own response (auth-session returns session status and
 * sets the `__Host-` cookie; auth-data returns data), because those differ. What is shared is the
 * SECURITY-relevant part — which reference/proof the verify reads, how the deps are wired from the
 * registry-mirrored settings, and which failures are terminal vs retryable vs transient (the ADR 20261106
 * fail-safe: a transient inability to verify is NEVER a forced sign-out).
 *
 * Pure except for `Date.now` (injected via the deps). Deno-clean (ADR 20261207): composes only the other
 * _shared/session mirrors, never `src/`.
 */
import { REFERENCE_COOKIE_NAME, parseReference } from "./session-domain.ts";
import { decodeAndVerify, hashSecret, generateNonce } from "./dpop-crypto.ts";
import { EDGE_DPOP_SETTINGS } from "./session-settings.ts";
import type { VerifySessionDeps, VerifyFailure } from "./session-verify.ts";
import type { SessionStoreQueries } from "./session-store.queries.ts";

/** The request URI the DPoP proof's `htu` must match: scheme+host+path, no query/fragment (RFC 9449 §4.2). */
export function expectedHtu(req: Request): string {
  const u = new URL(req.url);
  return `${u.origin}${u.pathname}`;
}

/** Read the opaque session reference from the `__Host-` cookie, or null if absent. */
export function readReferenceCookie(req: Request): string | null {
  const header = req.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === REFERENCE_COOKIE_NAME) return part.slice(eq + 1).trim();
  }
  return null;
}

/** The DPoP verify deps, built once per request from the registry-mirrored settings + the session store. */
export function buildVerifyDeps(store: SessionStoreQueries): VerifySessionDeps {
  return {
    store,
    dpop: { decodeAndVerify, hashSecret },
    nowMs: () => Date.now(),
    clockSkewMs: EDGE_DPOP_SETTINGS.proofClockSkewMs,
    proofMaxAgeMs: EDGE_DPOP_SETTINGS.proofMaxAgeMs,
    nonceLifetimeMs: EDGE_DPOP_SETTINGS.nonceLifetimeMs,
  };
}

/**
 * The fail-safe classification of a verify failure (ADR 20261106), shared so every endpoint treats the SAME
 * reason the SAME way:
 *   - transient (cannot_verify): a store/replay-cache that could not be read — hold and retry (503), NEVER a sign-out.
 *   - nonce     (dpop_nonce_required): issue a fresh server nonce + return the RFC 9449 §8 handshake (401).
 *   - terminal  (session_revoked/expired/unknown): the session is positively gone — the client re-authenticates (401).
 *   - retryable (the residual DPoP proof failures): re-create/re-mint the proof (400), never a sign-out.
 */
export type VerifyFailureCategory = "transient" | "nonce" | "terminal" | "retryable";

const TERMINAL_REASONS: ReadonlySet<string> = new Set([
  "session_revoked",
  "session_expired",
  "session_unknown",
]);

export function classifyVerifyFailure(failure: VerifyFailure): VerifyFailureCategory {
  if (failure.kind === "cannot_verify") return "transient";
  if (failure.reason === "dpop_nonce_required") return "nonce";
  if (TERMINAL_REASONS.has(failure.reason)) return "terminal";
  return "retryable";
}

/**
 * Rotate the server DPoP nonce for a session and persist it, returning the fresh nonce (RFC 9449 §8
 * handshake). ONE definition, shared by every BFF endpoint that issues the nonce challenge, so the
 * rotation's store semantics cannot drift between the session and data planes. Best-effort and
 * verify-neutral: `idleExpiresAtMs: null` (no idle advance — the request did not verify), and a missing
 * reference simply yields a fresh nonce without a write. Each endpoint builds its own 401 around the nonce.
 */
export async function rotateSessionNonce(
  store: SessionStoreQueries,
  reference: string | null
): Promise<string> {
  const freshNonce = generateNonce();
  const parsed = parseReference(reference);
  if (parsed.ok) {
    await store.writeSessionState(parsed.value.lookupId, {
      nonce: freshNonce,
      nonceAtMs: Date.now(),
      idleExpiresAtMs: null,
    });
  }
  return freshNonce;
}
