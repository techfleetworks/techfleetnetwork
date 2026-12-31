/**
 * marketing-subscribe.port — the contract for the OPTIONAL marketing newsletter subscription at sign up
 * (owner build-time spec D-81; ADR 20261212-auth-rebuild-signup). The adapter fronts EmailOctopus.
 *
 * NOT A SAFETY STEP (recover/report, never fail closed). Unlike sanctions/age/consent, a marketing
 * subscribe failure NEVER blocks or rolls back the sign-up: the account is already the member's, and a
 * newsletter signup is not a precondition for it. The command records the opt-in intent, fires this port
 * best-effort, and on failure recovers (the account stands) and reports (one event), per the error-handling
 * rule. It is called ONLY when the member ticked the optional box (opt-in, never by default).
 *
 * The adapter that calls EmailOctopus is DEFERRED to the sign-up realization slice. The EmailOctopus API
 * key and the target list id are config/secret NAMES (D-4): their VALUES are owner-provided at deploy and
 * never live in the repo. The pure decider only decides WHETHER to subscribe (the opt-in was given); it
 * holds no key, no list id, and no network concern.
 *
 * Layer: domain — pure interface, no I/O, no framework. Alias-free relative imports keep it loadable by
 * the cucumber step-def runner.
 */
import type { Result } from "../result";

export interface MarketingSubscribeInput {
  /** The normalized email to subscribe to the Tech Fleet marketing list. */
  email: string;
  correlationId: string;
}

/** A subscribe failure. Carries no key or list id; the command reports it and moves on (sign-up stands). */
export interface MarketingSubscribeError {
  reason: "subscribe_unavailable" | "subscribe_error";
  correlationId: string;
}

export interface MarketingSubscribePort {
  /**
   * Subscribe a consenting member to the marketing list. Called ONLY when the optional box was ticked.
   * A failure resolves `err`; the caller must recover (keep the account) and report — never roll back.
   */
  subscribe(
    input: MarketingSubscribeInput
  ): Promise<Result<{ kind: "subscribed"; correlationId: string }, MarketingSubscribeError>>;
}
