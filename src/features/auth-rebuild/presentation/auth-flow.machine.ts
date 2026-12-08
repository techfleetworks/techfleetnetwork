/**
 * auth-flow.machine — the reference XState v5 flow machine (ADR 20261208-auth-flow-state-machine).
 *
 * It realizes the canonical backbone from `flow-state-machine.port.ts`:
 *   idle → validating → awaiting_captcha → submitting → awaiting_mfa → setting_session → signed_in
 * with a terminal `failed` sink carrying one ReasonCode. A flow that doesn't use a step never fires its
 * event, so it simply never enters that state. `createAuthFlow` wraps an actor as a `FlowMachinePort` so
 * the service/presentation layers depend on the domain contract, not on XState's types.
 *
 * PR 04 ships the shape only: the machine coordinates state; it invokes NO ports and does NO I/O. The flow
 * PRs (06–22) each supply a machine that invokes the identity-engine/session ports as actors. Reuses the
 * already-present `xstate@5` dependency — no new dependency.
 *
 * Layer: presentation — imports XState and the domain port types; depends inward on domain, never on
 * data-source.
 */
import { setup, assign, createActor } from "xstate";
import {
  TERMINAL_FLOW_STATES,
  type FlowContext,
  type FlowEvent,
  type FlowMachinePort,
  type FlowState,
} from "../domain/ports/flow-state-machine.port";

export const authFlowMachine = setup({
  types: {
    context: {} as FlowContext,
    events: {} as FlowEvent,
    input: {} as { correlationId: string },
  },
}).createMachine({
  id: "authFlow",
  initial: "idle",
  context: ({ input }) => ({ correlationId: input.correlationId }),
  states: {
    idle: {
      on: { SUBMIT: "validating" },
    },
    validating: {
      on: {
        VALIDATED: "submitting",
        CAPTCHA_REQUIRED: "awaiting_captcha",
        VALIDATION_FAILED: {
          target: "failed",
          actions: assign(({ event }) => ({ reason: event.reason })),
        },
      },
    },
    awaiting_captcha: {
      on: {
        CAPTCHA_SOLVED: "submitting",
        FAILED: { target: "failed", actions: assign(({ event }) => ({ reason: event.reason })) },
      },
    },
    submitting: {
      on: {
        SUBMITTED: "setting_session",
        MFA_REQUIRED: {
          target: "awaiting_mfa",
          actions: assign(({ event }) => ({ challengeId: event.challengeId })),
        },
        FAILED: { target: "failed", actions: assign(({ event }) => ({ reason: event.reason })) },
      },
    },
    awaiting_mfa: {
      on: {
        MFA_SUBMITTED: "setting_session",
        FAILED: { target: "failed", actions: assign(({ event }) => ({ reason: event.reason })) },
      },
    },
    setting_session: {
      on: {
        SESSION_SET: {
          target: "signed_in",
          actions: assign(({ event }) => ({ userId: event.userId })),
        },
        FAILED: { target: "failed", actions: assign(({ event }) => ({ reason: event.reason })) },
      },
    },
    signed_in: { type: "final" },
    failed: { type: "final" },
  },
});

/** Wrap a started actor as a FlowMachinePort — the domain-level contract the rest of the app depends on. */
export function createAuthFlow(correlationId: string): FlowMachinePort {
  const actor = createActor(authFlowMachine, { input: { correlationId } });
  actor.start();
  return {
    get state(): FlowState {
      return actor.getSnapshot().value as FlowState;
    },
    get context(): FlowContext {
      return actor.getSnapshot().context;
    },
    send(event: FlowEvent): void {
      actor.send(event);
    },
    get done(): boolean {
      return TERMINAL_FLOW_STATES.includes(actor.getSnapshot().value as FlowState);
    },
  };
}
