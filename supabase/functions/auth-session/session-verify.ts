/**
 * session-verify — the edge mirror of the BFF verify orchestration
 * (src/features/auth-rebuild/service/verify-session.command.ts). Self-contained (ADR 20261207), so the
 * edge bundle carries its own copy of the policy; the parity test
 * (src/features/auth-rebuild/data-source/__tests__/edge-parity.test.ts) runs this and the domain command
 * against the SAME fakes and asserts an identical Result for every scenario, so the four session-binding
 * @security scenarios proven on the domain command hold here too, and a drift reds CI.
 *
 * THE FAIL-SAFE (ADR 20261106) is preserved exactly: a store/replay-cache that cannot be read is
 * `cannot_verify` (transient, never a forced sign-out); the replay check fails CLOSED; only a positive
 * revocation is terminal. Pure: ports injected, returns a Result, never throws.
 */
import {
  ok,
  err,
  type Result,
  type SessionRefusalReason,
  type SessionAudience,
  parseReference,
  constantTimeEqual,
  validateDpopClaims,
  isExpired,
  advanceIdleDeadline,
  type DpopProofClaims,
} from "./session-domain.ts";

/** One stored session row (mirror of domain/ports/session-store.port.ts StoredSession). */
export interface StoredSession {
  lookupId: string;
  secretSha256: string;
  boundJkt: string;
  userId: string;
  audience: SessionAudience;
  issuedAtMs: number;
  idleExpiresAtMs: number;
  absoluteExpiresAtMs: number;
  revokedAtMs: number | null;
}
export type SessionLookup =
  { kind: "found"; session: StoredSession } | { kind: "not_found" } | { kind: "unavailable" };
export type JtiRecord = "new" | "replay" | "unavailable";

export interface SessionStorePort {
  findByLookupId(lookupId: string): Promise<SessionLookup>;
  recordJtiIfNew(jti: string, expiresAtMs: number): Promise<JtiRecord>;
  touchIdle(lookupId: string, idleExpiresAtMs: number): Promise<void>;
}

export interface DpopVerifyPort {
  decodeAndVerify(proof: string): Promise<DpopProofClaims | null>;
  hashSecret(secret: string): Promise<string>;
}

export interface VerifySessionDeps {
  store: SessionStorePort;
  dpop: DpopVerifyPort;
  nowMs: () => number;
  clockSkewMs: number;
  proofMaxAgeMs: number;
}

export interface VerifySessionInput {
  reference: string | null;
  proof: string | null;
  method: string;
  url: string;
  requireNonce: boolean;
  expectedNonce: string | null;
}

export interface ActiveSession {
  userId: string;
  audience: SessionAudience;
  idleExpiresAtMs: number;
}

export type VerifyFailure =
  { kind: "refused"; reason: SessionRefusalReason } | { kind: "cannot_verify" };

const refuse = (reason: SessionRefusalReason): Result<never, VerifyFailure> =>
  err({ kind: "refused", reason });
const CANNOT_VERIFY: Result<never, VerifyFailure> = err({ kind: "cannot_verify" });

export async function verifySessionEdge(
  deps: VerifySessionDeps,
  input: VerifySessionInput
): Promise<Result<ActiveSession, VerifyFailure>> {
  const now = deps.nowMs();

  const parsed = parseReference(input.reference);
  if (!parsed.ok) return refuse("session_unknown");

  const lookup = await deps.store.findByLookupId(parsed.value.lookupId);
  if (lookup.kind === "unavailable") return CANNOT_VERIFY;
  if (lookup.kind === "not_found") return refuse("session_unknown");
  const session = lookup.session;

  const presentedHash = await deps.dpop.hashSecret(parsed.value.secret);
  if (!constantTimeEqual(presentedHash, session.secretSha256)) return refuse("session_unknown");

  if (session.revokedAtMs !== null) return refuse("session_revoked");

  if (
    isExpired(
      {
        idleExpiresAtMs: session.idleExpiresAtMs,
        absoluteExpiresAtMs: session.absoluteExpiresAtMs,
      },
      now
    )
  ) {
    return refuse("session_expired");
  }

  if (!input.proof) return refuse("dpop_invalid_proof");
  const claims = await deps.dpop.decodeAndVerify(input.proof);
  if (!claims) return refuse("dpop_invalid_proof");
  const claimCheck = validateDpopClaims(claims, {
    method: input.method,
    url: input.url,
    boundJkt: session.boundJkt,
    nowMs: now,
    requireNonce: input.requireNonce,
    expectedNonce: input.expectedNonce,
    clockSkewMs: deps.clockSkewMs,
  });
  if (!claimCheck.ok) return refuse(claimCheck.error);

  const jtiOutcome = await deps.store.recordJtiIfNew(
    claimCheck.value.jti,
    now + deps.proofMaxAgeMs
  );
  if (jtiOutcome === "replay") return refuse("dpop_replay");
  if (jtiOutcome === "unavailable") return CANNOT_VERIFY;

  const idleExpiresAtMs = advanceIdleDeadline(session.audience, now, session.absoluteExpiresAtMs);
  try {
    await deps.store.touchIdle(session.lookupId, idleExpiresAtMs);
  } catch {
    // Best-effort idle advance: the verify already succeeded; never fail it on a telemetry/convenience write.
  }

  return ok({ userId: session.userId, audience: session.audience, idleExpiresAtMs });
}
