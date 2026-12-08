/**
 * email-gateway.port — the contract for sending a transactional auth email (ADR
 * 20261208-auth-rebuild-ports-and-adapters).
 *
 * SCOPE / WHY THERE IS NO CLIENT ADAPTER IN PR 04: auth emails (verification, password reset) are sent
 * SERVER-SIDE — triggered by the identity engine (auth-broker / GoTrue) as a side effect of sign-up and
 * reset, and delivered by the existing mature email stack under `supabase/functions/_shared/email/`. So
 * PR 04 defines this port as the agreed seam but adds NO client-side email adapter and NO second email
 * stack. The first flow that needs to send an auth email directly (rather than as an identity-engine side
 * effect) supplies the adapter in its own PR, composing `_shared/email/`.
 *
 * Keeping the port here (and small) fixes the vocabulary so a later flow PR implements against a known
 * contract instead of inventing one — while the speculative part (an adapter with no caller yet) is
 * deliberately NOT built now ("don't build for a future you don't have").
 *
 * Layer: domain — pure interface, no I/O, no framework.
 */
import type { Result } from "../result";
import type { ReasonCode } from "../reason-codes/reason-codes.schema";

/** The transactional auth emails the rebuild may send. Closed set — no free-form template id. */
export type AuthEmailKind = "verification" | "password_reset";

export interface SendAuthEmailInput {
  kind: AuthEmailKind;
  /** The recipient address. The adapter hashes/strips it for logging; it is never recorded raw. */
  email: string;
  /** Post-action redirect, when the email carries a link. */
  redirectTo?: string;
  correlationId: string;
}

export interface EmailSendError {
  reason: ReasonCode;
  correlationId: string;
}

export interface EmailGatewayPort {
  send(
    input: SendAuthEmailInput,
  ): Promise<Result<{ kind: "sent"; correlationId: string }, EmailSendError>>;
}
