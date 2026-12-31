/**
 * sanctions-screen.port — the contract the sign-up command depends on to screen a new member against the
 * denied-party / sanctions list on the server for EVERY sign-up path (D-57 / D-58; ADR 20261212-auth-rebuild-signup).
 *
 * FAIL CLOSED (D-58): the only outcome that lets a sign-up proceed is an explicit `clear`. A `hit` refuses
 * the sign-up, and any error / timeout / unreachable screen also refuses it (never fail-open, replacing
 * today's empty-catch that lets people through). The adapter that fronts the real screening service is
 * DEFERRED to the sign-up realization slice (the edge function), like the confirm flow's engine adapter;
 * the pure decider consumes the OUTCOME of this port, so the fail-closed rule is proven at the domain
 * layer without a live service. The data SOURCE for the list is an owner/infra decision recorded with the
 * realization slice, not invented here.
 *
 * Layer: domain — pure interface, no I/O, no framework. Alias-free relative imports keep it loadable by
 * the cucumber step-def runner.
 */
import type { Result } from "../result";

/** A sanctions screening outcome. `clear` is the ONLY value that permits the sign-up (D-58 fail closed). */
export type SanctionsOutcome =
  { kind: "clear"; correlationId: string } | { kind: "hit"; correlationId: string };

/** A screening error — the decider treats this exactly like a `hit`: refuse and report (never proceed). */
export interface SanctionsError {
  /** A non-revealing reason the screen could not complete (timeout, unreachable, provider error). */
  reason: "screen_unavailable" | "screen_timeout" | "screen_error";
  correlationId: string;
}

export interface SanctionsScreenInput {
  /** The normalized email being screened; the adapter may also screen any other collected identity data. */
  email: string;
  correlationId: string;
}

export interface SanctionsScreenPort {
  /**
   * Screen one prospective member. Resolves `ok` ONLY with a `clear` or `hit` outcome; a provider failure
   * resolves `err` (a `SanctionsError`), which the command treats as a refusal (fail closed, D-58).
   */
  screen(input: SanctionsScreenInput): Promise<Result<SanctionsOutcome, SanctionsError>>;
}
