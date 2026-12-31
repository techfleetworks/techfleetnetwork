/**
 * session-store.gateway — the adapter that implements SessionPort. PR 04 ships the SEAM; the real
 * device-bound opaque session store (D-43, hardened C) is built in PR 05. So this adapter fixes the shape
 * and the fail-safe defaults now, and PR 05 supplies the real reader/refresher.
 *
 * FAIL-SAFE DEFAULT (ADR 20261106-server-side-session-revocation): with no reader wired, `verify` and
 * `refreshIfExpiringSoon` return `cannot_verify` — the retryable, never-sign-out branch. The one thing
 * this must never do is return `revoked` (which signs the person out) when it simply doesn't know yet.
 * A transient "don't know" can only ever hold and retry.
 *
 * NO TIMEOUT / MARGIN CONSTANTS HERE. Idle/absolute session timeouts have one owner,
 * src/lib/session-timeout-policy.ts (ADR-0049); the token-refresh margin lands with the real store in
 * PR 05. Re-declaring either here would reintroduce the two-clock bug ADR-0049 removed.
 *
 * Layer: data-source — returns `Result`, never throws across the boundary.
 */
// Relative (alias-free) imports so the cucumber step-def runner can load this pure adapter directly —
// it depends only on the rebuild domain. (Adapters that reach outside auth-rebuild, e.g. the
// identity-engine gateway, keep "@/" aliases and are proven by vitest instead.)
import { ok, err, type Result } from "../domain/result";
import type {
  SessionPort,
  SessionVerification,
  SessionUnavailable,
  RefreshOutcome,
} from "../domain/ports/session.port";

const UNAVAILABLE: SessionUnavailable = { kind: "cannot_verify", retryable: true };

/**
 * What the underlying store reports. `active`/`revoked` are known facts; `unavailable` means the store
 * could not be read right now. PR 05 supplies a reader backed by the Postgres session table; until then
 * the default reader returns `unavailable` (fail-safe).
 */
export type SessionRead =
  | { kind: "active"; userId: string; expiresAtMs: number }
  | { kind: "revoked" }
  | { kind: "unavailable" };

export interface SessionStoreDeps {
  /** Read the current session fact. Default: `unavailable` (the un-wired, fail-safe seam). */
  read?: () => Promise<SessionRead>;
  /**
   * Attempt a refresh. Default: `unavailable`. PR 05 supplies the real refresher (app-owned refresh,
   * ADR-0054). A refresher that cannot refresh returns `unavailable`, never `revoked`.
   */
  refresh?: () => Promise<SessionRead>;
}

const defaultRead = async (): Promise<SessionRead> => ({ kind: "unavailable" });

export function createSessionStoreGateway(deps: SessionStoreDeps = {}): SessionPort {
  const read = deps.read ?? defaultRead;
  const refresh = deps.refresh ?? defaultRead;

  return {
    async verify(): Promise<Result<SessionVerification, SessionUnavailable>> {
      // Fail-safe is STRUCTURAL: a reader that THROWS/REJECTS (PR 05's Postgres reader does network I/O,
      // so a thrown error is its common failure mode) must map to `cannot_verify`, exactly like a reader
      // that resolves `unavailable`. Only a POSITIVE `revoked` fact ever reaches the sign-out branch — a
      // transport failure can never force a sign-out (the June-2026 lockout class). This `catch` REPORTS by
      // returning a typed retryable error, never a swallow.
      let r: SessionRead;
      try {
        r = await read();
      } catch {
        return err(UNAVAILABLE);
      }
      switch (r.kind) {
        case "active":
          return ok({ kind: "active", userId: r.userId, expiresAtMs: r.expiresAtMs });
        case "revoked":
          return ok({ kind: "revoked" });
        case "unavailable":
          return err(UNAVAILABLE);
      }
    },

    async refreshIfExpiringSoon(_nowMs: number): Promise<Result<RefreshOutcome, SessionUnavailable>> {
      // PR 04 seam: the margin decision ("is it expiring soon?") lands with the real store in PR 05, which
      // owns the token-expiry clock. Here we simply route the refresher's answer, keeping the fail-safe:
      // an un-refreshable session is `cannot_verify`, never a forced sign-out.
      void _nowMs;
      // Same structural fail-safe: a thrown/rejected refresher is `cannot_verify`, never a sign-out.
      let r: SessionRead;
      try {
        r = await refresh();
      } catch {
        return err(UNAVAILABLE);
      }
      switch (r.kind) {
        case "active":
          return ok({ refreshed: true, expiresAtMs: r.expiresAtMs });
        case "revoked":
          // The store positively says revoked — surface it so the caller's NEXT verify() signs out.
          // (Refresh itself returns unavailable-shaped failure so it never directly forces a sign-out.)
          return err(UNAVAILABLE);
        case "unavailable":
          return err(UNAVAILABLE);
      }
    },
  };
}
