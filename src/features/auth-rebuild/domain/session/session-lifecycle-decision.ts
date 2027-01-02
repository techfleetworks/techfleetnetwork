/**
 * session-lifecycle-decision — classify WHY a session has ended (or that it is still active), in the
 * member-facing vocabulary (Feature 3.3; D-23 / D-72). This is the policy layer ON TOP of the pure
 * lifetime math (`session-lifetime.ts`, which owns the idle/absolute instants): it turns a pair of
 * deadlines + "now" into one outcome and its member-facing reason code.
 *
 * Why a separate module from `session-lifetime.ts`: that module is pure arithmetic with no knowledge
 * of the reason-code vocabulary. This module maps its result to `ReasonCode`, so the lifetime math
 * stays dependency-free and the reason mapping lives in exactly one place. The reason codes it returns
 * are members of the owner-reviewed closed list (`reason-codes.schema.ts`), so the type and the
 * load-time registry validation both pin them — a typo here will not compile.
 *
 * Layer: domain — pure, no I/O, no framework, no request/response. The edge BFF keeps its own separate
 * SECURITY reason (`session_expired`, see `_shared/session/session-reason.ts`); this member-facing
 * idle-vs-absolute split is what the rebuild's session-end screens (Feature 1.10) render.
 */
import type { SessionDeadlines } from "./session-lifetime";
import type { ReasonCode } from "../reason-codes/reason-codes.schema";

export type LifecycleOutcome = "active" | "idle_timeout" | "absolute_limit";

export interface LifecycleDecision {
  readonly outcome: LifecycleOutcome;
  /** The member-facing reason code for a terminal outcome; `null` while the session is active. */
  readonly reasonCode: ReasonCode | null;
}

/**
 * Classify a session at `nowMs` from its deadlines.
 *
 * ABSOLUTE-FIRST precedence is deliberate and load-bearing. `advanceIdleDeadline` caps the idle
 * deadline at the absolute backstop, so for a session that stays active right up to its 30-day limit
 * `idleExpiresAtMs === absoluteExpiresAtMs`. At that instant BOTH checks are true; the member reached
 * the absolute bound (AUTH-BDD-0325 "the absolute backstop ends even an active session"), so absolute
 * must win. Checking idle first would mislabel that active session as an idle timeout. For a genuinely
 * idle session the idle deadline is strictly earlier (8h < 30d) and absolute is still in the future, so
 * idle is reported (AUTH-BDD-0327 / 0323). Ties therefore resolve to absolute; strictly-earlier idle
 * resolves to idle — which is exactly the decided behaviour.
 */
export function decideSessionLifecycle(
  deadlines: SessionDeadlines,
  nowMs: number
): LifecycleDecision {
  if (nowMs >= deadlines.absoluteExpiresAtMs) {
    return { outcome: "absolute_limit", reasonCode: "session_absolute_limit" };
  }
  if (nowMs >= deadlines.idleExpiresAtMs) {
    return { outcome: "idle_timeout", reasonCode: "session_idle_timeout" };
  }
  return { outcome: "active", reasonCode: null };
}
