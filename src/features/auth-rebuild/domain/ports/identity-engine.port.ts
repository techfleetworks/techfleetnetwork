/**
 * identity-engine.port — the contract the service layer depends on to authenticate a person
 * (ADR 20261208-auth-rebuild-ports-and-adapters). The adapter (data-source/identity-engine.gateway.ts)
 * implements it by fronting the existing `auth-broker` edge function; the service never talks to the SDK
 * or the edge directly, only to this interface.
 *
 * Operations mirror the real `auth-broker` routes (supabase/functions/auth-broker/schemas.ts) — not a
 * speculative surface. Every method returns the rebuild's `Result`; no throw crosses the boundary, and
 * every failure carries ONE closed-list `ReasonCode` (Feature 1.9), never a raw provider message.
 *
 * Layer: domain — pure interface, no I/O, no framework, no request/response. Alias-free relative imports
 * keep it loadable by the cucumber step-def runner.
 */
import type { Result } from "../result";
import type { ReasonCode } from "../reason-codes/reason-codes.schema";

/** A failed identity operation: one closed-list reason, the correlation id, an optional retry hint. */
export interface IdentityError {
  reason: ReasonCode;
  correlationId: string;
  /** Server-issued retry-after (seconds), when the failure is rate-limited. */
  retryAfterSeconds?: number;
}

/** The identity providers linked to an email (privacy-preserving hint only; never confirms existence). */
export type IdentityProvider = "password" | "google";

export type SignInOutcome =
  | { kind: "signed_in"; userId: string; correlationId: string }
  | { kind: "mfa_required"; challengeId: string; correlationId: string };

export type SignUpOutcome =
  | { kind: "verification_email_sent"; correlationId: string }
  | { kind: "signed_in"; userId: string; correlationId: string };

export interface SignInInput {
  email: string;
  password: string;
  captchaToken?: string;
  correlationId: string;
}

export interface SignUpInput {
  email: string;
  password: string;
  captchaToken?: string;
  fullName?: string;
  redirectTo?: string;
  correlationId: string;
}

export interface ResetRequestInput {
  email: string;
  captchaToken?: string;
  redirectTo?: string;
  correlationId: string;
}

export interface ResetCompleteInput {
  newPassword: string;
  correlationId: string;
}

export interface SignOutInput {
  scope: "local" | "global";
  correlationId: string;
}

export interface IdentityCheckInput {
  email: string;
  correlationId: string;
}

/**
 * The identity engine. Each method is one `auth-broker` route. Reset-request always resolves `ok`
 * (kind: password_reset_email_sent) on the happy path to resist account enumeration — the adapter
 * preserves that, matching RESET_REQUEST_RES.
 */
export interface IdentityEnginePort {
  signInWithPassword(input: SignInInput): Promise<Result<SignInOutcome, IdentityError>>;
  signUp(input: SignUpInput): Promise<Result<SignUpOutcome, IdentityError>>;
  requestPasswordReset(
    input: ResetRequestInput,
  ): Promise<Result<{ kind: "password_reset_email_sent"; correlationId: string }, IdentityError>>;
  completePasswordReset(
    input: ResetCompleteInput,
  ): Promise<Result<{ kind: "password_updated"; correlationId: string }, IdentityError>>;
  signOut(
    input: SignOutInput,
  ): Promise<Result<{ kind: "signed_out"; correlationId: string }, IdentityError>>;
  checkIdentity(
    input: IdentityCheckInput,
  ): Promise<Result<{ providers: IdentityProvider[]; correlationId: string }, IdentityError>>;
}
