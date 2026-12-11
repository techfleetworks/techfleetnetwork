/**
 * session-store.port — the SERVER-side contract the BFF uses to read and update the session store
 * (ADR 20261211-auth-rebuild-session-store). Distinct from `session.port.ts`, which is the CLIENT's view
 * of its own session (verify/refresh). This one is what the edge `auth-session` function needs: fetch a
 * row by its lookup id, record a DPoP `jti` for replay detection, revoke, and advance the idle deadline.
 *
 * Every method returns a KNOWN fact or an explicit `unavailable` — a transport failure is surfaced as
 * `unavailable`, never as "not found" or "revoked", so the verify command can keep the fail-safe (a store
 * that cannot be read is `cannot_verify`, never a forced sign-out; ADR 20261106).
 *
 * Layer: domain — pure interface, no I/O, no framework, no request/response.
 */
import type { SessionAudience } from "../session/session-lifetime";

/** One stored session row, as the store returns it (the secret itself is never stored — only its hash). */
export interface StoredSession {
  lookupId: string;
  secretSha256: string;
  boundJkt: string;
  userId: string;
  audience: SessionAudience;
  issuedAtMs: number;
  idleExpiresAtMs: number;
  absoluteExpiresAtMs: number;
  /** A non-null value is a positive revocation (terminal). null = not revoked. */
  revokedAtMs: number | null;
}

export type SessionLookup =
  { kind: "found"; session: StoredSession } | { kind: "not_found" } | { kind: "unavailable" };

/** Outcome of trying to record a proof's `jti` in the replay cache. */
export type JtiRecord = "new" | "replay" | "unavailable";

export interface SessionStorePort {
  /** Fetch the session row by its (non-secret) lookup id. */
  findByLookupId(lookupId: string): Promise<SessionLookup>;
  /**
   * Record `jti` if it has not been seen; expires at `expiresAtMs`. `new` = first use (accept), `replay`
   * = already seen (refuse), `unavailable` = could not check (the command treats this as cannot_verify,
   * failing closed — it never accepts a proof whose replay status is unknown).
   */
  recordJtiIfNew(jti: string, expiresAtMs: number): Promise<JtiRecord>;
  /** Advance the idle deadline after activity. Best-effort; a failure must not fail the verify. */
  touchIdle(lookupId: string, idleExpiresAtMs: number): Promise<void>;
}
