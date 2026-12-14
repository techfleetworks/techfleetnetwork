/**
 * verify-session.command — the BFF's one orchestration for "is this request's session valid, and is the
 * request proving the bound device key?" (ADR 20261211-auth-rebuild-session-store / 20261118-bff-dpop).
 *
 * It is a thin service handler: it depends on PORTS (the session store, the DPoP crypto), injects them,
 * and returns a `Result` — no `request`/`response`, no SDK, no throw. The edge `auth-session` function
 * builds the ports from the request and calls this; the exact same code is exercised by the BDD scenarios
 * with in-memory fakes, so the security contract is tested where it is owned.
 *
 * THE FAIL-SAFE (ADR 20261106): three outcomes, kept distinct by type. `ok` = active (proceed). A
 * `refused` failure is terminal (401 + audit event; the client re-authenticates). A `cannot_verify`
 * failure is transient (503; hold and retry — NEVER a forced sign-out). A store/replay-cache that cannot
 * be read is `cannot_verify`, and the replay check fails CLOSED (an unknown replay status is never
 * accepted), so neither a transport blip nor an unverifiable proof can sign a member out or let a replay
 * through.
 *
 * Layer: service — depends inward on domain + ports only.
 */
import { err, ok, isErr, type Result } from "../domain/result";
import type { SessionStorePort } from "../domain/ports/session-store.port";
import type { DpopVerifyPort } from "../domain/ports/dpop-verify.port";
import type { SessionRefusalReason } from "../domain/session/session-reason";
import type { SessionAudience } from "../domain/session/session-lifetime";
import { advanceIdleDeadline, isExpired } from "../domain/session/session-lifetime";
import { parseReference, constantTimeEqual } from "../domain/session/session-reference";
import { validateDpopClaims, nonceIfFresh } from "../domain/dpop/dpop-proof";

export interface VerifySessionDeps {
  store: SessionStorePort;
  dpop: DpopVerifyPort;
  nowMs: () => number;
  /** From the DPoP registry settings (proofClockSkewMs, proofMaxAgeMs, nonceLifetimeMs). */
  clockSkewMs: number;
  proofMaxAgeMs: number;
  /** The server-nonce lifetime: a stored nonce older than this is treated as absent (re-handshake). */
  nonceLifetimeMs: number;
}

export interface VerifySessionInput {
  /** The raw reference from the __Host- cookie. */
  reference: string | null;
  /** The raw compact DPoP proof from the request header. */
  proof: string | null;
  /** The actual request method + target URI the proof must match. */
  method: string;
  url: string;
  /**
   * Whether this operation requires a fresh server nonce (true for verify/revoke; false only for the first
   * `create` proof, which binds the key before any nonce exists). The EXPECTED nonce is NOT an input: it is
   * resolved here from the session row the command already reads, so the nonce-freshness policy and the one
   * row read live in a single layer (ADR 20261213 — the rejected alternative was to pre-read the row in the
   * orchestration and pass the nonce in, which doubles the read and splits the policy).
   */
  requireNonce: boolean;
}

export interface ActiveSession {
  userId: string;
  audience: SessionAudience;
  /** The advanced idle deadline; the orchestration persists it in the single post-verify row write. */
  idleExpiresAtMs: number;
}

/** A terminal refusal (re-authenticate) vs a transient inability to verify (hold and retry). */
export type VerifyFailure =
  { kind: "refused"; reason: SessionRefusalReason } | { kind: "cannot_verify" };

const refuse = (reason: SessionRefusalReason): Result<never, VerifyFailure> =>
  err({ kind: "refused", reason });
const CANNOT_VERIFY: Result<never, VerifyFailure> = err({ kind: "cannot_verify" });

export async function verifySession(
  deps: VerifySessionDeps,
  input: VerifySessionInput
): Promise<Result<ActiveSession, VerifyFailure>> {
  const now = deps.nowMs();

  // 1) Shape-check the reference before any store work. A malformed reference is "unknown" (do not leak
  //    which part was wrong).
  const parsed = parseReference(input.reference);
  if (!parsed.ok) return refuse("session_unknown");

  // 2) Look up the row. A store that cannot be read is cannot_verify (fail-safe), never "unknown".
  const lookup = await deps.store.findByLookupId(parsed.value.lookupId);
  if (lookup.kind === "unavailable") return CANNOT_VERIFY;
  if (lookup.kind === "not_found") return refuse("session_unknown");
  const session = lookup.session;

  // 3) Constant-time verifier compare. A mismatch is "unknown" — the SAME response body as not_found, so
  //    there is no content oracle (proven by VS-002). A residual TIMING difference remains (not_found at
  //    step 2 returns before this hash+compare runs) and is NOT equalized here on purpose: it is dominated
  //    by the store's own index-hit-vs-miss timing, which this layer cannot control, and the lookupId is a
  //    128-bit random UUID, so a timing probe only confirms existence to an attacker already holding a
  //    valid reference — not an enumeration vector. The lookupId entropy is the accepted control (F1).
  const presentedHash = await deps.dpop.hashSecret(parsed.value.secret);
  if (!constantTimeEqual(presentedHash, session.secretSha256)) return refuse("session_unknown");

  // 4) Positive revocation is terminal.
  if (session.revokedAtMs !== null) return refuse("session_revoked");

  // 5) Expiry (idle or absolute) is terminal — but is NOT a forced sign-out mid-work: it is a normal
  //    end-of-session the client handles by re-authenticating.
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

  // 6) DPoP: verify the signature + compute jkt (crypto), then run the pure claim rules.
  if (!input.proof) return refuse("dpop_invalid_proof");
  const claims = await deps.dpop.decodeAndVerify(input.proof);
  if (!claims) return refuse("dpop_invalid_proof");
  // The expected nonce is the one this session was last issued, but only if still within its lifetime
  // (RFC 9449 §8). A missing or stale nonce resolves to null → with requireNonce the claim check refuses
  // `dpop_nonce_required`, and the orchestration issues a fresh nonce for the retry.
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

  // 7) Replay: record the jti. A repeat is a refusal; an unavailable cache fails CLOSED to cannot_verify
  //    (never accept a proof whose replay status is unknown).
  const jtiOutcome = await deps.store.recordJtiIfNew(
    claimCheck.value.jti,
    now + deps.proofMaxAgeMs
  );
  if (jtiOutcome === "replay") return refuse("dpop_replay");
  if (jtiOutcome === "unavailable") return CANNOT_VERIFY;

  // 8) Compute the advanced idle deadline and RETURN it. The command performs NO `auth_sessions` write:
  //    the orchestration folds this idle advance and the nonce rotation into ONE best-effort UPDATE on the
  //    row (ADR 20261213 — one hot-row write per verify). That write is best-effort by the same fail-safe
  //    logic that governed the old touchIdle: it must NEVER turn an already-valid verify into a
  //    cannot_verify; the worst case is a slightly short idle deadline (re-auth sooner) or an un-rotated
  //    nonce (the next request re-handshakes). The guarantee now lives where the write lives (index.ts).
  const idleExpiresAtMs = advanceIdleDeadline(session.audience, now, session.absoluteExpiresAtMs);
  return ok({ userId: session.userId, audience: session.audience, idleExpiresAtMs });
}
