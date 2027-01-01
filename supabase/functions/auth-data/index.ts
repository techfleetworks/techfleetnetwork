// @edge-auth required
/**
 * auth-data — the BFF data proxy (ADR 20261214-auth-rebuild-bff-data-proxy, realized here as PR 05b-ii).
 *
 * The browser holds NO data-plane credential: every read/write is a POST here. The proxy
 *   (1) VERIFIES the device-bound session + DPoP proof (the SHARED _shared/session verifier, parity-proven
 *       against the domain),
 *   (2) AUTHORIZES the specific { resource, action } for the verified principal itself — deny-by-default, a
 *       valid proof is NOT permission (Identity Propagation control 4), then
 *   (3) reaches member data ONLY as the least-privilege narrow Postgres role (never service_role), returning
 *       ONLY the data — no internal identity or assertion is echoed (control 9 / threat T6).
 *
 * TOKEN POSTURE (OWASP JWT Cheat Sheet; B1 threat model). The proxy trusts NO client-tamperable token:
 *   - It consumes NO GoTrue/bearer JWT for authorization. `verify_jwt = false` (config.toml) turns OFF the
 *     platform JWT gate precisely so a forged/absent JWT cannot short-circuit the function — authentication
 *     is done in-code by the reference + DPoP proof, which is strictly stronger. A bearer token on the
 *     request is ignored; it can authorize nothing.
 *   - The only token verified is the DPoP proof (a JWS). Its verification is hardened in the shared
 *     dpop-crypto.ts: alg PINNED to ES256 (alg:none and RS/HS confusion refused BEFORE key import), the
 *     signature verified against the proof's embedded EC P-256 key, a private key in the header refused, and
 *     the pure claim rules (htm/htu/iat-skew/jti/nonce + the bound-key check) applied in session-domain.ts.
 *   - The session is an OPAQUE reference in a `__Host-` HttpOnly cookie, not a JWT: there is no client-
 *     readable/tamperable claim. The secret is compared to a server-side SHA-256, so a tampered cookie
 *     yields `session_unknown`; the `__Host-` prefix forbids Domain/Path tampering and non-Secure origins.
 *   - Replay is guarded server-side (recordJtiIfNew fails CLOSED), so a captured proof is single-use.
 *
 * INERTNESS (ADR 20261208): hard-gated on the `auth_data` cutover flag — OFF today (no row ⇒ OFF), so every
 * request is 404 and nothing runs. Fail-closed even if flipped on: DATA_ACCESS_POLICY is empty (every op
 * refused) and AUTH_SVC_DB_URL is unset (the data seam refuses), so no data is reachable until the
 * per-resource grants + the narrow role are provisioned in later reviewed slices.
 *
 * THE FAIL-SAFE (ADR 20261106), via the shared classification: a transient inability to verify is 503 (hold
 * + retry), never a forced sign-out; only a positive revoke/expiry/unknown is terminal (401).
 *
 * Composes _shared (never hand-rolls auth/CORS/response): getAdminClient, flagEnabled, handleCors +
 * jsonResponse + parseJsonBody, withAuditWrapper + auditEdgeEvent, and the shared session verifier +
 * request helpers. Self-contained otherwise (ADR 20261207).
 */
import { getAdminClient } from "../_shared/admin-client.ts";
import { flagEnabled, type FeatureFlagClient } from "../_shared/feature-flags.ts";
import { handleCors, jsonResponse, parseJsonBody } from "../_shared/http.ts";
import { withAuditWrapper, auditEdgeEvent, type AuditedRequestContext } from "../_shared/audit.ts";
import { createSessionStoreQueries } from "../_shared/session/session-store.queries.ts";
import { verifySessionEdge } from "../_shared/session/session-verify.ts";
import {
  readReferenceCookie,
  expectedHtu,
  buildVerifyDeps,
  classifyVerifyFailure,
  rotateSessionNonce,
} from "../_shared/session/session-request.ts";
import { decideDataAccess, DATA_ACCESS_POLICY, AUTH_DATA_FLAG_KEY } from "./data-access.ts";
import { dataReachProvisioned } from "./narrow-db.ts";

const FN = "auth-data";
const DPOP_HEADER = "DPoP";
const NONCE_HEADER = "DPoP-Nonce";

interface ResponseExtras {
  nonce?: string;
  wwwAuthenticate?: string;
}

/** Compose the shared `jsonResponse` (never hand-roll `new Response` — arch-gate), adding the nonce header. */
function respond(body: unknown, status: number, extras: ResponseExtras = {}): Response {
  const res = jsonResponse(body, status);
  res.headers.set("Access-Control-Expose-Headers", "DPoP-Nonce, x-trace-id");
  if (extras.nonce) res.headers.set(NONCE_HEADER, extras.nonce);
  if (extras.wwwAuthenticate) res.headers.set("WWW-Authenticate", extras.wwwAuthenticate);
  return res;
}

const route = async (req: Request, ctx: AuditedRequestContext): Promise<Response> => {
  const preflight = handleCors(req);
  if (preflight) return preflight;
  if (req.method !== "POST") return respond({ error: "method_not_allowed" }, 405);

  // HARD inertness gate: with the cutover flag OFF (today's state — no row ⇒ OFF) the endpoint does nothing.
  // The admin client is read-only here and narrowed to the flag reader's minimal shape.
  const flagOn = await flagEnabled(
    getAdminClient() as unknown as FeatureFlagClient,
    AUTH_DATA_FLAG_KEY,
    null
  );
  if (!flagOn) return respond({ error: "not_found" }, 404);

  // Bounded, content-type-checked body read (DoS-safe). parseJsonBody throws a Response on 413/415/400.
  let body: unknown;
  try {
    body = await parseJsonBody(req, 4096);
  } catch (e) {
    if (e instanceof Response) return e;
    return respond({ error: "invalid_body" }, 400);
  }

  const store = createSessionStoreQueries(getAdminClient(), FN);

  // (1) AUTHENTICATE: verify the device-bound session + DPoP proof. No bearer/GoTrue JWT is read or trusted.
  const reference = readReferenceCookie(req);
  const verified = await verifySessionEdge(buildVerifyDeps(store), {
    reference,
    proof: req.headers.get(DPOP_HEADER),
    method: req.method,
    url: expectedHtu(req),
    requireNonce: true,
  });
  if (!verified.ok) {
    switch (classifyVerifyFailure(verified.error)) {
      case "transient":
        return respond({ error: "cannot_verify" }, 503); // hold + retry, never a forced sign-out
      case "nonce": {
        // RFC 9449 §8 handshake: rotate the server nonce (shared, best-effort) so the client can retry.
        const freshNonce = await rotateSessionNonce(store, reference);
        return respond({ error: "use_dpop_nonce" }, 401, {
          nonce: freshNonce,
          wwwAuthenticate: 'DPoP error="use_dpop_nonce"',
        });
      }
      case "terminal":
        return respond({ error: "session_invalid" }, 401); // positively revoked/expired/unknown
      case "retryable":
        return respond({ error: "dpop_failed" }, 400); // re-create/re-mint the proof
    }
  }

  // (2) AUTHORIZE for the verified principal — deny-by-default. A valid proof is not permission (control 4).
  // The policy is EMPTY today, so every operation is refused here regardless of the request.
  const principal = { userId: verified.value.userId, audience: verified.value.audience };
  const operation = (body as { operation?: unknown } | null)?.operation;
  const decision = decideDataAccess(principal, operation, DATA_ACCESS_POLICY);
  if (!decision.ok) {
    void auditEdgeEvent(getAdminClient(), {
      fn: FN,
      event: "auth_data_refused",
      userId: principal.userId,
      traceId: ctx.traceId,
      severity: "info",
      fields: [`reason:${decision.error}`],
    });
    // The refusal names no withheld resource — there is no authorization oracle.
    return respond({ error: decision.error }, 403);
  }

  // (3) REACH DATA only as the narrow role (never service_role). The live reach (the Postgres driver + query)
  // lands at cutover when the role is provisioned (P1) — a reviewed follow-up (see the ADR). Until then, and
  // this point is unreachable anyway (the policy is empty), the proxy FAILS CLOSED rather than fall back to a
  // broader credential.
  void auditEdgeEvent(getAdminClient(), {
    fn: FN,
    event: dataReachProvisioned() ? "auth_data_reach_deferred" : "auth_data_reach_unprovisioned",
    userId: principal.userId,
    traceId: ctx.traceId,
    severity: "warn",
    fields: [`resource:${decision.value.resource}`, `action:${decision.value.action}`],
  });
  return respond({ error: "data_unavailable" }, 503);
};

// The audit wrapper wraps the ENTRYPOINT directly (arch-gate check-edge-audit-wrapper-coverage), so no
// request runs unaudited. The serve side-effect is guarded so node tooling can import this without Deno.
if (typeof Deno !== "undefined") Deno.serve(withAuditWrapper(FN, route));
