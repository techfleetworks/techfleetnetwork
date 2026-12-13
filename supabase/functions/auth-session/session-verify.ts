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
  isErr,
  type Result,
  type SessionRefusalReason,
  type SessionAudience,
  parseReference,
  constantTimeEqual,
  validateDpopClaims,
  nonceIfFresh,
  isExpired,
  advanceIdleDeadline,
  computeSessionDeadlines,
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
  lastNonce: string | null;
  lastNonceAtMs: number | null;
}
export type SessionLookup =
  { kind: "found"; session: StoredSession } | { kind: "not_found" } | { kind: "unavailable" };
export type JtiRecord = "new" | "replay" | "unavailable";

export interface SessionStorePort {
  findByLookupId(lookupId: string): Promise<SessionLookup>;
  recordJtiIfNew(jti: string, expiresAtMs: number): Promise<JtiRecord>;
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
  nonceLifetimeMs: number;
}

export interface VerifySessionInput {
  reference: string | null;
  proof: string | null;
  method: string;
  url: string;
  requireNonce: boolean;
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
  const expectedNonce = nonceIfFresh(
    session.lastNonce,
    session.lastNonceAtMs,
    now,
    deps.nonceLifetimeMs
  );
  const claimCheck = validateDpopClaims(claims, {
    method: input.method,
    url: input.url,
    boundJkt: session.boundJkt,
    nowMs: now,
    requireNonce: input.requireNonce,
    expectedNonce,
    clockSkewMs: deps.clockSkewMs,
  });
  if (isErr(claimCheck)) return refuse(claimCheck.error);

  const jtiOutcome = await deps.store.recordJtiIfNew(
    claimCheck.value.jti,
    now + deps.proofMaxAgeMs
  );
  if (jtiOutcome === "replay") return refuse("dpop_replay");
  if (jtiOutcome === "unavailable") return CANNOT_VERIFY;

  // No auth_sessions write here: the orchestration folds idle advance + nonce rotation into ONE best-effort
  // UPDATE (ADR 20261213). The command returns the advanced idle deadline for that write.
  const idleExpiresAtMs = advanceIdleDeadline(session.audience, now, session.absoluteExpiresAtMs);
  return ok({ userId: session.userId, audience: session.audience, idleExpiresAtMs });
}

// ───────────────────────────── create (mint) orchestration ──────────────────────────────
//
// Extracted from the handler (judge-arch PR 05a-ii F2) so the mint-for-self invariant is pinned by a test,
// not only by reading the handler. Two security-critical rules live here and are asserted by
// src/features/auth-rebuild/data-source/__tests__/create-policy.test.ts:
//   1. mint-for-self — `userId` is a REQUIRED input (D-44). The kernel has no access to a request body, so it
//      structurally CANNOT derive the subject from caller-controlled input; the handler passes the verified
//      GoTrue JWT subject. A future edit that tried to read userId from the body could not reach this kernel.
//   2. a captured create proof cannot mint twice — the proof is replay-guarded (recordJtiIfNew) BEFORE any
//      row is written, and the replay check fails CLOSED (store unavailable → cannot_verify, never a mint).
// The create proof self-binds: boundJkt is the proof's own jkt, so validateDpopClaims' bound-key check
// passes by construction and requireNonce is false (no nonce exists before the first session).

export interface CreateSessionDeps {
  store: Pick<SessionStorePort, "recordJtiIfNew">;
  dpop: Pick<DpopVerifyPort, "decodeAndVerify">;
  nowMs: () => number;
  clockSkewMs: number;
  proofMaxAgeMs: number;
}

export interface CreateSessionInput {
  /** The subject, from the VERIFIED GoTrue JWT — never a request body (the kernel cannot see one). */
  userId: string;
  audience: SessionAudience;
  proof: string | null;
  method: string;
  url: string;
}

export interface CreateMint {
  userId: string;
  audience: SessionAudience;
  boundJkt: string;
  issuedAtMs: number;
  idleExpiresAtMs: number;
  absoluteExpiresAtMs: number;
}

export async function decideCreateEdge(
  deps: CreateSessionDeps,
  input: CreateSessionInput
): Promise<Result<CreateMint, VerifyFailure>> {
  const now = deps.nowMs();

  if (!input.proof) return refuse("dpop_invalid_proof");
  const claims = await deps.dpop.decodeAndVerify(input.proof);
  if (!claims) return refuse("dpop_invalid_proof");

  const claimCheck = validateDpopClaims(claims, {
    method: input.method,
    url: input.url,
    boundJkt: claims.jkt, // self-bind: the create proof defines the device key it binds
    nowMs: now,
    requireNonce: false, // no nonce exists before the first session
    expectedNonce: null,
    clockSkewMs: deps.clockSkewMs,
  });
  if (isErr(claimCheck)) return refuse(claimCheck.error);

  // Replay-guard the create proof BEFORE minting (fails CLOSED: unavailable → cannot_verify, never a mint).
  const jti = await deps.store.recordJtiIfNew(claimCheck.value.jti, now + deps.proofMaxAgeMs);
  if (jti === "replay") return refuse("dpop_replay");
  if (jti === "unavailable") return CANNOT_VERIFY;

  const deadlines = computeSessionDeadlines(input.audience, now);
  return ok({
    userId: input.userId,
    audience: input.audience,
    boundJkt: claims.jkt,
    issuedAtMs: now,
    idleExpiresAtMs: deadlines.idleExpiresAtMs,
    absoluteExpiresAtMs: deadlines.absoluteExpiresAtMs,
  });
}
