/**
 * session-lifetime — pure computation of a session's idle and absolute deadlines from the one TTL owner.
 *
 * The durations live in the auth-settings registry (D-72: member idle 8 h / absolute 30 d; admin idle
 * 30 min / absolute 8 h). This module READS them and turns them into instants for a given issue time; it
 * NEVER declares a timeout duration of its own (ADR-0049's single-owner guard — the registry, not this
 * module, owns the numbers). So there is still exactly one place the durations live.
 *
 * Layer: domain — pure, no I/O, no framework. Imports the registry (also domain) by relative path.
 */
import { AUTH_SETTINGS } from "../settings/auth-settings.registry";

export type SessionAudience = "member" | "admin";

export interface SessionDeadlines {
  idleExpiresAtMs: number;
  absoluteExpiresAtMs: number;
}

/** The idle + absolute bounds (ms) for one audience, from the registry. */
function boundsFor(audience: SessionAudience): { idleMs: number; absoluteMs: number } {
  return AUTH_SETTINGS.session[audience];
}

/**
 * Deadlines for a session created at `issuedAtMs`. Idle fires after a stretch of no activity; absolute is
 * the hard backstop from issue. Absolute is always >= idle (the registry schema already guarantees
 * absoluteMs > idleMs, so the computed instants cannot invert).
 */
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

/**
 * The new idle deadline after activity at `nowMs`, never allowed past the absolute backstop. Activity
 * advances idle; it can never extend a session beyond its absolute lifetime (an abandoned/hijacked
 * session is still bounded). Returns the absolute instant if advancing idle would exceed it.
 */
export function advanceIdleDeadline(
  audience: SessionAudience,
  nowMs: number,
  absoluteExpiresAtMs: number
): number {
  const { idleMs } = boundsFor(audience);
  const candidate = nowMs + idleMs;
  return candidate > absoluteExpiresAtMs ? absoluteExpiresAtMs : candidate;
}

/** True when `nowMs` is at or past either deadline — the session is expired (not revoked). */
export function isExpired(deadlines: SessionDeadlines, nowMs: number): boolean {
  return nowMs >= deadlines.idleExpiresAtMs || nowMs >= deadlines.absoluteExpiresAtMs;
}
