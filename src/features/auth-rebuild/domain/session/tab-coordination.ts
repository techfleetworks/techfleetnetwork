/**
 * tab-coordination — decide what ONE browser tab does when another tab broadcasts a session change
 * (Feature 3.3, Task 4; D-43). When a member has several tabs open, a sign-out, a token refresh, or a
 * "stay signed in" in one tab must be reflected in the others: an idle or absolute sign-out in one tab
 * signs out every tab (AUTH-BDD-0332); a fresh reference from one tab's refresh is ADOPTED by the
 * others instead of each racing its own refresh (AUTH-BDD-0331 / 0352 / 0781 / 0832); and dismissing
 * the idle warning in one tab closes it in every tab (AUTH-BDD-0314).
 *
 * This module is the pure DECISION half of that coordination. The adapter (built with the session-flow
 * cutover, behind `auth_session`) owns the transport — a `BroadcastChannel` with a storage-event
 * fallback — and the side effects (clearing local state, closing a dialog). This reducer only maps
 * "(what this tab knows) + (the message that arrived)" to one action, so the rule is unit-testable
 * without a browser or a channel.
 *
 * LOAD-BEARING: the channel holds NO AUTHORITY. The server session store remains the single source of a
 * session's validity (hardened C, D-43); this coordination is a UX-correctness and optimisation layer,
 * never a security boundary. So the reducer is deliberately conservative — it never REVIVES a
 * signed-out tab from a peer message, and it never regresses to an older reference. A lost or duplicated
 * broadcast can only cost a redundant server round-trip, never a wrong authorisation.
 *
 * Layer: domain — pure, no I/O, no framework, no request/response, no `window`, no `BroadcastChannel`.
 */
import type { LifecycleOutcome } from "./session-lifecycle-decision";

/**
 * Why a peer tab signed out. The two member-facing lifecycle ends are reused from
 * `session-lifecycle-decision` (never re-spelled here); `manual` is a deliberate sign-out and `revoked`
 * is a server revocation.
 */
export type SignOutCause = Exclude<LifecycleOutcome, "active"> | "manual" | "revoked";

/** A message broadcast by another tab. `origin` is the sender's tab id; a tab ignores its own echo. */
export type TabMessage =
  | { readonly kind: "signed_out"; readonly origin: string; readonly cause: SignOutCause }
  | {
      readonly kind: "reference_refreshed";
      readonly origin: string;
      readonly referenceVersion: number;
    }
  | { readonly kind: "stay_signed_in"; readonly origin: string };

/** What this tab currently knows about its own session. */
export interface TabState {
  /** This tab's own id — a message from this id is our own echo and is ignored. */
  readonly selfTabId: string;
  /** The reference version this tab holds; a peer refresh is adopted only when strictly newer. */
  readonly referenceVersion: number;
  readonly status: "active" | "signed_out";
}

export type IgnoreReason = "self_echo" | "already_signed_out" | "stale_reference";

export type TabAction =
  | { readonly action: "sign_out"; readonly cause: SignOutCause }
  | { readonly action: "adopt_reference"; readonly referenceVersion: number }
  | { readonly action: "close_idle_warning" }
  | { readonly action: "ignore"; readonly reason: IgnoreReason };

/**
 * Decide this tab's reaction to a peer message. Precedence is deliberate:
 *
 *  1. Own echo — never act on a message this tab itself broadcast.
 *  2. Already signed out — a dead tab ignores every peer message; nothing revives it from the channel
 *     (only a fresh server sign-in does). This is the "no authority" rule.
 *  3. A peer sign-out signs this tab out too, carrying the cause through for the reason screen.
 *  4. A peer "stay signed in" closes this tab's idle warning.
 *  5. A peer refresh is adopted ONLY when its reference is strictly newer; an equal or older version is
 *     stale (two tabs that refreshed together converge on the newer one and neither loops).
 */
export function decideTabCoordination(state: TabState, message: TabMessage): TabAction {
  if (message.origin === state.selfTabId) {
    return { action: "ignore", reason: "self_echo" };
  }
  if (state.status === "signed_out") {
    return { action: "ignore", reason: "already_signed_out" };
  }
  switch (message.kind) {
    case "signed_out":
      return { action: "sign_out", cause: message.cause };
    case "stay_signed_in":
      return { action: "close_idle_warning" };
    case "reference_refreshed":
      return message.referenceVersion > state.referenceVersion
        ? { action: "adopt_reference", referenceVersion: message.referenceVersion }
        : { action: "ignore", reason: "stale_reference" };
  }
}
