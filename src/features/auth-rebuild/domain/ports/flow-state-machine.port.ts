/**
 * flow-state-machine.port — the canonical state vocabulary every auth flow narrows from
 * (ADR 20261208-auth-flow-state-machine). The presentation-layer XState machine
 * (presentation/auth-flow.machine.ts) implements this; later flow PRs each supply a machine that conforms.
 *
 * The backbone: idle → validating → awaiting_captcha → submitting → awaiting_mfa → setting_session →
 * signed_in, with a terminal `failed` sink carrying one ReasonCode. A flow that doesn't use a step simply
 * never enters it. Transitions are driven by `Result`: an `ok` advances; an `err` routes to `failed` with
 * the reason — so a failure can never silently no-op a transition.
 *
 * Layer: domain — pure types, no XState import, no I/O. (The presentation machine imports XState and these
 * types; the dependency points presentation → domain, never the reverse.)
 */
import type { ReasonCode } from "../reason-codes/reason-codes.schema";

/** The canonical states. `signed_in` and `failed` are terminal. */
export type FlowState =
  | "idle"
  | "validating"
  | "awaiting_captcha"
  | "submitting"
  | "awaiting_mfa"
  | "setting_session"
  | "signed_in"
  | "failed";

/** The events a flow machine accepts. Each flow uses the subset its steps need. */
export type FlowEvent =
  | { type: "SUBMIT" }
  | { type: "VALIDATED" }
  | { type: "VALIDATION_FAILED"; reason: ReasonCode }
  | { type: "CAPTCHA_REQUIRED" }
  | { type: "CAPTCHA_SOLVED"; token: string }
  | { type: "SUBMITTED" }
  | { type: "MFA_REQUIRED"; challengeId: string }
  | { type: "MFA_SUBMITTED"; code: string }
  | { type: "SESSION_SET"; userId: string }
  | { type: "FAILED"; reason: ReasonCode };

/** The machine's context: the correlation id threaded through the flow, and the terminal reason on fail. */
export interface FlowContext {
  correlationId: string;
  /** Set only in the `failed` state — the one closed-list reason the flow ended on. */
  reason?: ReasonCode;
  /** Set only in `signed_in`. */
  userId?: string;
  /** The MFA challenge id while in `awaiting_mfa`. */
  challengeId?: string;
}

/**
 * The port a flow machine satisfies: expose its current state and context, accept an event, and say
 * whether it has reached a terminal state. The XState machine conforms to this so the service/presentation
 * layers depend on this domain contract, not on XState's own types.
 */
export interface FlowMachinePort {
  readonly state: FlowState;
  readonly context: FlowContext;
  send(event: FlowEvent): void;
  readonly done: boolean;
}

/** The terminal states, exported so a conformance test can assert `done` matches them. */
export const TERMINAL_FLOW_STATES: readonly FlowState[] = ["signed_in", "failed"];
