/**
 * sign-in.command — the reference service-layer command handler (ADR
 * 20261208-auth-rebuild-ports-and-adapters). It proves the vertical slice: a handler depends on a domain
 * PORT (not the SDK, not an edge call, not a request/response), is given its dependency, returns `Result`,
 * and is fully testable in Node with a fake engine.
 *
 * PR 04 ships this one handler to fix the shape; each flow PR adds its own command(s) here. The handler is
 * the single place a use case's steps live — not an edge handler, not a component (boundary placement).
 *
 * Layer: service — orchestrates domain ports; no I/O, no framework, no request/response.
 */
import type { Result } from "../domain/result";
import type {
  IdentityEnginePort,
  IdentityError,
  SignInInput,
  SignInOutcome,
} from "../domain/ports/identity-engine.port";

/** Dependencies are injected (ports), so the handler is testable without wiring a real adapter. */
export interface SignInDeps {
  identityEngine: IdentityEnginePort;
}

/**
 * Handle a password sign-in. The command is thin by design: validation lives in the domain, the broker
 * call lives in the adapter, and this layer owns the use-case orchestration and returns the typed outcome.
 * It passes the `Result` straight through — later flow PRs extend this to also drive the flow machine and
 * record an activity event, still through ports.
 */
export async function signInWithPassword(
  deps: SignInDeps,
  input: SignInInput,
): Promise<Result<SignInOutcome, IdentityError>> {
  return deps.identityEngine.signInWithPassword(input);
}
