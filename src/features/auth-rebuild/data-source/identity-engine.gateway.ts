/**
 * identity-engine.gateway — the adapter that implements IdentityEnginePort by fronting the existing
 * `auth-broker` edge function (ADR 20261208-auth-rebuild-ports-and-adapters). This is the ONLY place the
 * rebuild talks to the broker; the service/presentation layers depend on the port, never on this.
 *
 * TRANSPORT CONTRACT (why this is the data-source layer's job): the broker encodes business outcomes as a
 * TYPED body with a NON-2xx status (e.g. 401 invalid_credentials, 429 rate_limited, 502
 * client_session_write_failed) — see supabase/functions/auth-broker/index.ts. `invokeEdge` (ADR 20261110)
 * raises a non-2xx as a thrown `EdgeInvokeError` whose `cause` is the supabase `FunctionsHttpError`
 * carrying the original `Response`. So translating broker → `Result` means reading the typed `{ code }`
 * off that response here, in the one layer allowed to know about transport. Every recovered code is run
 * through `toReasonCode`, so the port only ever yields a CLOSED-LIST `ReasonCode` — never a raw provider
 * string (Feature 1.9).
 *
 * NO LIVE CONSUMER YET: PR 04 ships this adapter inert (no flow imports it); the sign-in flow PR (PR 13)
 * is the first to exercise it against the live broker. PR 04 proves the mapping with unit tests + fakes.
 *
 * Layer: data-source — the only layer that reaches outward. Returns `Result`; never throws across the
 * boundary; expected business failures are NOT reported (silentReport) — they are normal outcomes.
 */
import { z } from "zod";
import { invokeEdge } from "@/lib/edge/invokeEdge";
import { EdgeInvokeError } from "@/lib/errors/AppError";
import { ok, err, type Result } from "@/features/auth-rebuild/domain/result";
import { toReasonCode } from "@/features/auth-rebuild/domain/reason-codes/reason-codes.mapping";
import type {
  IdentityEnginePort,
  IdentityError,
  IdentityProvider,
  SignInInput,
  SignInOutcome,
  SignUpInput,
  SignUpOutcome,
  ResetRequestInput,
  ResetCompleteInput,
  SignOutInput,
  IdentityCheckInput,
} from "@/features/auth-rebuild/domain/ports/identity-engine.port";

/** Minimal client-side schema for the broker's 2xx success envelope (the fields the adapter reads). */
const brokerSuccess = z.object({
  ok: z.literal(true),
  kind: z.string(),
  userId: z.string().optional(),
  challengeId: z.string().optional(),
  providers: z.array(z.enum(["password", "google"])).optional(),
  correlationId: z.string(),
});
type BrokerSuccess = z.infer<typeof brokerSuccess>;

/**
 * Translate a thrown broker call into an IdentityError. Reads the broker's typed `{ code, retryAfter }`
 * off the non-2xx response body when present; otherwise derives a transient reason from the retriable
 * flag; otherwise `unexpected`. Always a closed-list reason (via toReasonCode).
 */
async function toIdentityError(e: unknown, correlationId: string): Promise<IdentityError> {
  if (e instanceof EdgeInvokeError) {
    // AppError assigns `cause` at runtime (AppError.ts) but the app's lib target (ES2020) predates
    // `Error.cause`, so it is not on the static type — read it through a cast. (The clean owner-side fix,
    // a typed `errorBody` field on EdgeInvokeError, touches the shared edge seam and is ticketed; see the
    // ports-and-adapters ADR, "Known bounded limits (a)".)
    const cause = (e as { cause?: unknown }).cause;
    const ctx = (cause as { context?: Response } | undefined)?.context;
    let rawCode: string | undefined;
    let retryAfter: number | undefined;
    if (ctx && typeof ctx.clone === "function") {
      try {
        const body: unknown = await ctx.clone().json();
        if (body && typeof body === "object") {
          const b = body as { code?: unknown; retryAfter?: unknown };
          if (typeof b.code === "string") rawCode = b.code;
          if (typeof b.retryAfter === "number") retryAfter = b.retryAfter;
        }
      } catch {
        // Body was not JSON (e.g. a gateway/5xx HTML page). Fall through to the status-derived reason —
        // the failure is still surfaced, never swallowed.
      }
    }
    const reason = rawCode
      ? toReasonCode(rawCode)
      : e.retriable || e.status === 503
        ? toReasonCode("service_unavailable")
        : toReasonCode("unexpected");
    return { reason, correlationId, retryAfterSeconds: retryAfter };
  }
  // A non-edge throw is unexpected; unknown counts as our system (Feature 1.9 TR-2).
  return { reason: toReasonCode("unexpected"), correlationId };
}

/** Call one broker route, returning the parsed success envelope or throwing (handled by the caller). */
async function callBroker(
  route: string,
  body: Record<string, unknown>,
): Promise<BrokerSuccess> {
  return invokeEdge<BrokerSuccess>(`auth-broker/${route}`, {
    body,
    responseSchema: brokerSuccess,
    // Business failures are expected outcomes, not incidents: the adapter classifies them itself.
    silentReport: true,
  });
}

export function createIdentityEngineGateway(): IdentityEnginePort {
  return {
    async signInWithPassword(input: SignInInput): Promise<Result<SignInOutcome, IdentityError>> {
      try {
        const r = await callBroker("sign-in/password", {
          email: input.email,
          password: input.password,
          captchaToken: input.captchaToken,
          correlationId: input.correlationId,
        });
        if (r.kind === "mfa_required" && r.challengeId) {
          return ok({ kind: "mfa_required", challengeId: r.challengeId, correlationId: r.correlationId });
        }
        if (r.kind === "signed_in" && r.userId) {
          return ok({ kind: "signed_in", userId: r.userId, correlationId: r.correlationId });
        }
        // A 2xx body we don't recognize is a contract break on our side → system.
        return err({ reason: toReasonCode("unexpected"), correlationId: input.correlationId });
      } catch (e) {
        return err(await toIdentityError(e, input.correlationId));
      }
    },

    async signUp(input: SignUpInput): Promise<Result<SignUpOutcome, IdentityError>> {
      try {
        const r = await callBroker("sign-up/password", {
          email: input.email,
          password: input.password,
          captchaToken: input.captchaToken,
          fullName: input.fullName,
          redirectTo: input.redirectTo,
          correlationId: input.correlationId,
        });
        if (r.kind === "signed_in" && r.userId) {
          return ok({ kind: "signed_in", userId: r.userId, correlationId: r.correlationId });
        }
        if (r.kind === "verification_email_sent") {
          return ok({ kind: "verification_email_sent", correlationId: r.correlationId });
        }
        return err({ reason: toReasonCode("unexpected"), correlationId: input.correlationId });
      } catch (e) {
        return err(await toIdentityError(e, input.correlationId));
      }
    },

    async requestPasswordReset(
      input: ResetRequestInput,
    ): Promise<Result<{ kind: "password_reset_email_sent"; correlationId: string }, IdentityError>> {
      try {
        const r = await callBroker("password-reset/request", {
          email: input.email,
          captchaToken: input.captchaToken,
          redirectTo: input.redirectTo,
          correlationId: input.correlationId,
        });
        // The broker always returns this kind on success (anti-enumeration); a mismatch is a contract break.
        if (r.kind === "password_reset_email_sent") {
          return ok({ kind: "password_reset_email_sent", correlationId: r.correlationId });
        }
        return err({ reason: toReasonCode("unexpected"), correlationId: input.correlationId });
      } catch (e) {
        return err(await toIdentityError(e, input.correlationId));
      }
    },

    async completePasswordReset(
      input: ResetCompleteInput,
    ): Promise<Result<{ kind: "password_updated"; correlationId: string }, IdentityError>> {
      try {
        const r = await callBroker("password-reset/complete", {
          newPassword: input.newPassword,
          correlationId: input.correlationId,
        });
        if (r.kind === "password_updated") {
          return ok({ kind: "password_updated", correlationId: r.correlationId });
        }
        return err({ reason: toReasonCode("unexpected"), correlationId: input.correlationId });
      } catch (e) {
        return err(await toIdentityError(e, input.correlationId));
      }
    },

    async signOut(
      input: SignOutInput,
    ): Promise<Result<{ kind: "signed_out"; correlationId: string }, IdentityError>> {
      try {
        const r = await callBroker("sign-out", {
          scope: input.scope,
          correlationId: input.correlationId,
        });
        if (r.kind === "signed_out") {
          return ok({ kind: "signed_out", correlationId: r.correlationId });
        }
        return err({ reason: toReasonCode("unexpected"), correlationId: input.correlationId });
      } catch (e) {
        return err(await toIdentityError(e, input.correlationId));
      }
    },

    async checkIdentity(
      input: IdentityCheckInput,
    ): Promise<Result<{ providers: IdentityProvider[]; correlationId: string }, IdentityError>> {
      try {
        const r = await callBroker("identity/check", {
          email: input.email,
          correlationId: input.correlationId,
        });
        if (r.kind === "identity_hint" && r.providers) {
          return ok({ providers: r.providers, correlationId: r.correlationId });
        }
        return err({ reason: toReasonCode("unexpected"), correlationId: input.correlationId });
      } catch (e) {
        return err(await toIdentityError(e, input.correlationId));
      }
    },
  };
}
