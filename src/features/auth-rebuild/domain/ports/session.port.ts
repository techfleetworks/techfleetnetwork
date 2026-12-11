/**
 * session.port — the contract for the person's session: verify it, and refresh it before it expires
 * (ADR 20261208-auth-rebuild-ports-and-adapters). The adapter (data-source/session-store.gateway.ts) is
 * the seam PR 05 fills with the Postgres session store (D-43); PR 04 ships the interface + a stub so the
 * shape is fixed now.
 *
 * THE ONE INVARIANT THIS PORT PROTECTS (ADR 20261106-server-side-session-revocation): a transient
 * inability to verify is NOT a revoked session. "revoked" is terminal → the caller signs out; "cannot
 * verify" is retryable (503-class) → the caller holds and retries and NEVER forces a sign-out (that was
 * the June-2026 lockout class). The two are different types here so a caller cannot conflate them.
 *
 * Idle/absolute timeouts are NOT re-declared here — they have one owner, src/lib/session-timeout-policy.ts
 * (ADR-0049). The session adapter consumes that owner; this port never carries a timeout constant.
 *
 * Layer: domain — pure interface, no I/O, no framework.
 */
import type { Result } from "../result";

/** The outcome of verifying the current session. */
export type SessionVerification =
  | { kind: "active"; userId: string; expiresAtMs: number }
  | { kind: "revoked" };

/**
 * A transient failure to verify or refresh. `retryable` is always true: this is the "cannot verify" case
 * the ADR insists must never force a sign-out. It is a distinct type from `{ kind: "revoked" }` so the
 * two can never be handled by the same branch.
 */
export interface SessionUnavailable {
  kind: "cannot_verify";
  retryable: true;
}

/** The result of a refresh attempt. `refreshed` is false when the session was already comfortably valid. */
export interface RefreshOutcome {
  refreshed: boolean;
  expiresAtMs: number;
}

export interface SessionPort {
  /**
   * Verify the current session. `active`/`revoked` are both successful reads of a known fact;
   * `SessionUnavailable` means the fact could not be read right now (hold and retry, do not sign out).
   */
  verify(): Promise<Result<SessionVerification, SessionUnavailable>>;

  /**
   * Refresh the session if it expires within the owner's margin (app-owned refresh, ADR-0054). `nowMs`
   * is passed in (not read from a clock inside the port) so the behavior is deterministic and testable.
   * A transient failure is `SessionUnavailable`; only a genuinely invalid refresh token is a `revoked`
   * verification on the next `verify()`.
   */
  refreshIfExpiringSoon(nowMs: number): Promise<Result<RefreshOutcome, SessionUnavailable>>;
}
