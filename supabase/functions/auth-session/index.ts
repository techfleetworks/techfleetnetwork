// @edge-auth required
/**
 * auth-session — the BFF session endpoint (ADR 20261118-auth-data-access-bff-dpop / 20261211 / 20261213).
 *
 * Three operations over POST, device-bound by DPoP (RFC 9449) and keyed by an opaque reference in a
 * `__Host-` HttpOnly cookie — the browser never holds a bearer token (D-43 "hardened C"):
 *   • create — mint a session FOR THE AUTHENTICATED CALLER. The userId comes from the verified GoTrue JWT
 *     (`requireAuthenticatedRequest`), NEVER the body; the audience from `has_role`. The create DPoP proof
 *     binds the device key (bound_jkt = the proof's computed jkt). Sets the cookie + issues the first nonce.
 *   • verify — is this request's session valid AND is it proving the bound device key? Validation is the
 *     shared `verifySessionEdge` (parity-proven against the domain command). On success it rotates the
 *     server nonce + advances idle in ONE best-effort row write; on `dpop_nonce_required` it issues a nonce.
 *   • revoke — prove possession (a full verify), then positively revoke + clear the cookie.
 *
 * verify_jwt = false (config.toml): the BFF does its OWN authentication (reference + DPoP proof), so the
 * platform JWT gate is off for verify/revoke; `create` still authenticates the GoTrue JWT itself.
 *
 * INERTNESS (ADR 20261208): the whole endpoint is hard-gated on the `auth_session` cutover flag. With the
 * flag OFF (its state today — no row ⇒ OFF) every request gets 404 and the function touches nothing. This
 * is the flag-off inertness the cutover proof asserts.
 *
 * THE FAIL-SAFE (ADR 20261106): a transient inability to verify is 503 (`cannot_verify`) — hold and retry,
 * NEVER a forced sign-out. Only a positive revocation / expiry / unknown reference is terminal (401). Every
 * DPoP proof failure is retryable (the client re-handshakes the nonce or re-creates its device key), never
 * a sign-out. The post-verify row write is best-effort: it can never turn a valid verify into a failure.
 *
 * Composes _shared (never hand-rolls auth/CORS/admin — scoped rules): requireAuthenticatedRequest, flagEnabled,
 * getAdminClient, handleCors + jsonResponse, withAuditWrapper. Self-contained otherwise (ADR 20261207).
 */
import { getAdminClient } from "../_shared/admin-client.ts";
import { requireAuthenticatedRequest } from "../_shared/request-auth.ts";
import { flagEnabled, type FeatureFlagClient } from "../_shared/feature-flags.ts";
import { handleCors, jsonResponse, parseJsonBody } from "../_shared/http.ts";
import { withAuditWrapper, auditEdgeEvent, type AuditedRequestContext } from "../_shared/audit.ts";
import { createSessionStoreQueries } from "./session-store.queries.ts";
import {
  verifySessionEdge,
  decideCreateEdge,
  type VerifySessionDeps,
  type CreateSessionDeps,
  type VerifyFailure,
} from "./session-verify.ts";
import {
  decodeAndVerify,
  hashSecret,
  generateNonce,
  generateReferenceParts,
} from "./dpop-crypto.ts";
import { EDGE_DPOP_SETTINGS } from "./session-settings.ts";
import {
  AUTH_SESSION_FLAG_KEY,
  REFERENCE_COOKIE_NAME,
  buildReferenceCookie,
  clearReferenceCookie,
  formatReference,
  parseReference,
  type SessionAudience,
} from "./session-domain.ts";

const FN = "auth-session";
const DPOP_HEADER = "DPoP";
const NONCE_HEADER = "DPoP-Nonce";

/** The request URI the DPoP proof's `htu` must match: scheme+host+path, no query/fragment (RFC 9449 §4.2). */
function expectedHtu(req: Request): string {
  const u = new URL(req.url);
  return `${u.origin}${u.pathname}`;
}

/** Read the opaque session reference from the `__Host-` cookie, or null if absent. */
function readReferenceCookie(req: Request): string | null {
  const header = req.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === REFERENCE_COOKIE_NAME) return part.slice(eq + 1).trim();
  }
  return null;
}

interface ResponseExtras {
  cookie?: string;
  nonce?: string;
  wwwAuthenticate?: string;
}

/**
 * Build a JSON response by COMPOSING the shared `jsonResponse` (never hand-rolling `new Response` — the
 * edge handler rule, enforced by arch-gate), then adding this endpoint's response-only headers (the rotated
 * nonce the browser must be able to read, the `__Host-` Set-Cookie, the DPoP `WWW-Authenticate` challenge).
 * `jsonResponse` copies `jsonHeaders` into a fresh Headers instance, so these mutations never touch the
 * shared object.
 */
function respond(body: unknown, status: number, extras: ResponseExtras = {}): Response {
  const res = jsonResponse(body, status);
  // The browser must be able to READ the rotated nonce (the HttpOnly cookie is handled automatically).
  res.headers.set("Access-Control-Expose-Headers", "DPoP-Nonce, x-trace-id");
  if (extras.cookie) res.headers.set("Set-Cookie", extras.cookie);
  if (extras.nonce) res.headers.set(NONCE_HEADER, extras.nonce);
  if (extras.wwwAuthenticate) res.headers.set("WWW-Authenticate", extras.wwwAuthenticate);
  return res;
}

/** The DPoP verify deps, built once per request from the registry-mirrored settings + the admin store. */
function verifyDeps(store: ReturnType<typeof createSessionStoreQueries>): VerifySessionDeps {
  return {
    store,
    dpop: { decodeAndVerify, hashSecret },
    nowMs: () => Date.now(),
    clockSkewMs: EDGE_DPOP_SETTINGS.proofClockSkewMs,
    proofMaxAgeMs: EDGE_DPOP_SETTINGS.proofMaxAgeMs,
    nonceLifetimeMs: EDGE_DPOP_SETTINGS.nonceLifetimeMs,
  };
}

function createDeps(store: ReturnType<typeof createSessionStoreQueries>): CreateSessionDeps {
  return {
    store,
    dpop: { decodeAndVerify },
    nowMs: () => Date.now(),
    clockSkewMs: EDGE_DPOP_SETTINGS.proofClockSkewMs,
    proofMaxAgeMs: EDGE_DPOP_SETTINGS.proofMaxAgeMs,
  };
}

/** Terminal refusals (the client re-authenticates): a positive revocation / expiry / unknown reference. */
const TERMINAL = new Set(["session_revoked", "session_expired", "session_unknown"]);

/**
 * Issue (or re-issue) a fresh server nonce and return the RFC 9449 §8 handshake 401 so the client can
 * retry. A nonce-only best-effort write (no idle advance: the request did not verify). Shared by verify and
 * revoke so the handshake has one definition.
 */
async function issueNonceChallenge(
  store: ReturnType<typeof createSessionStoreQueries>,
  reference: string | null
): Promise<Response> {
  const freshNonce = generateNonce();
  const parsed = parseReference(reference);
  if (parsed.ok) {
    await store.writeSessionState(parsed.value.lookupId, {
      nonce: freshNonce,
      nonceAtMs: Date.now(),
      idleExpiresAtMs: null,
    });
  }
  return respond({ error: "use_dpop_nonce" }, 401, {
    nonce: freshNonce,
    wwwAuthenticate: 'DPoP error="use_dpop_nonce"',
  });
}

/**
 * Map a verify FAILURE to a response, shared by verify and revoke. The only operation-specific case is the
 * terminal one (verify clears the cookie + 401; revoke treats it as an idempotent no-op), supplied by
 * `onTerminal`. cannot_verify → 503 (hold/retry); nonce handshake → 401; residual DPoP proof failures →
 * retryable 400 (never a forced sign-out — ADR 20261106).
 */
async function respondToVerifyFailure(
  store: ReturnType<typeof createSessionStoreQueries>,
  reference: string | null,
  failure: VerifyFailure,
  onTerminal: (reason: string) => Response
): Promise<Response> {
  if (failure.kind === "cannot_verify") return respond({ error: "cannot_verify" }, 503);
  const reason = failure.reason;
  if (reason === "dpop_nonce_required") return issueNonceChallenge(store, reference);
  if (TERMINAL.has(reason)) return onTerminal(reason);
  // dpop_invalid_proof / dpop_key_mismatch / dpop_replay: retryable (re-create or re-mint the proof).
  return respond({ error: "dpop_failed", reason }, 400);
}

async function handleCreate(
  req: Request,
  ctx: AuditedRequestContext,
  store: ReturnType<typeof createSessionStoreQueries>
): Promise<Response> {
  // userId from the VERIFIED GoTrue JWT — never the body (mint-for-self only).
  const auth = await requireAuthenticatedRequest(req, FN);
  if (auth instanceof Response) return auth;

  // Audience from has_role. FAIL CLOSED on an RPC error: do NOT default to "member", because a member
  // session is deliberately LONGER-lived than an admin's (member idle 8h / abs 30d vs admin 30min / 8h,
  // session-settings.ts) — silently down-tiering an admin on a transient error would weaken the
  // short-admin-session control (D-23/D-72). A cannot-verify is retryable, never a wrong-audience mint.
  const { data: isAdmin, error: roleError } = await getAdminClient().rpc("has_role", {
    _user_id: auth.userId,
    _role: "admin",
  });
  if (roleError) {
    void auditEdgeEvent(getAdminClient(), {
      fn: FN,
      event: "auth_session_create_role_check_failed",
      userId: auth.userId,
      traceId: ctx.traceId,
      severity: "error",
      errorMessage: roleError.message,
    });
    return respond({ error: "cannot_verify" }, 503);
  }
  const audience: SessionAudience = isAdmin === true ? "admin" : "member";

  // Mint decision (proof validation + self-bind + replay-guard-before-insert) is the extracted, TESTED
  // kernel; the handler supplies the verified subject and does only the I/O (crypto, insert, cookie).
  const decision = await decideCreateEdge(createDeps(store), {
    userId: auth.userId,
    audience,
    proof: req.headers.get(DPOP_HEADER),
    method: req.method,
    url: expectedHtu(req),
  });
  if (!decision.ok) {
    if (decision.error.kind === "cannot_verify") return respond({ error: "cannot_verify" }, 503);
    return respond({ error: decision.error.reason }, 400);
  }
  const mint = decision.value;

  const { lookupId, secret } = generateReferenceParts();
  const initialNonce = generateNonce();
  const inserted = await store.insertSession({
    lookupId,
    secretSha256: await hashSecret(secret),
    boundJkt: mint.boundJkt,
    userId: mint.userId,
    audience: mint.audience,
    issuedAtMs: mint.issuedAtMs,
    idleExpiresAtMs: mint.idleExpiresAtMs,
    absoluteExpiresAtMs: mint.absoluteExpiresAtMs,
    initialNonce,
    initialNonceAtMs: mint.issuedAtMs,
  });
  if (!inserted) return respond({ error: "cannot_verify" }, 503);

  void auditEdgeEvent(getAdminClient(), {
    fn: FN,
    event: "auth_session_created",
    table: "auth_sessions",
    userId: mint.userId,
    traceId: ctx.traceId,
    severity: "info",
    fields: [`audience:${mint.audience}`],
  });

  const reference = formatReference(lookupId, secret);
  const maxAgeSeconds = Math.floor((mint.absoluteExpiresAtMs - mint.issuedAtMs) / 1000);
  return respond({ status: "active", expiresAtMs: mint.idleExpiresAtMs }, 201, {
    cookie: buildReferenceCookie(reference, maxAgeSeconds),
    nonce: initialNonce,
  });
}

async function handleVerify(
  req: Request,
  ctx: AuditedRequestContext,
  store: ReturnType<typeof createSessionStoreQueries>
): Promise<Response> {
  const reference = readReferenceCookie(req);
  const deps = verifyDeps(store);
  const result = await verifySessionEdge(deps, {
    reference,
    proof: req.headers.get(DPOP_HEADER),
    method: req.method,
    url: expectedHtu(req),
    requireNonce: true,
  });

  if (result.ok) {
    // Success: rotate the nonce + advance idle in ONE best-effort write. The lookupId is known from the
    // reference we just verified. A write failure never downgrades this 200 (the session IS valid): the
    // worst case is an un-rotated nonce, which makes the next request re-handshake.
    const now = Date.now();
    const freshNonce = generateNonce();
    const parsed = parseReference(reference);
    if (parsed.ok) {
      await store.writeSessionState(parsed.value.lookupId, {
        nonce: freshNonce,
        nonceAtMs: now,
        idleExpiresAtMs: result.value.idleExpiresAtMs,
      });
    }
    return respond(
      { status: "active", userId: result.value.userId, expiresAtMs: result.value.idleExpiresAtMs },
      200,
      { nonce: freshNonce }
    );
  }

  return respondToVerifyFailure(store, reference, result.error, (reason) => {
    // Terminal: the client re-authenticates. Clear the cookie so a dead reference is not re-sent.
    void auditEdgeEvent(getAdminClient(), {
      fn: FN,
      event: "auth_session_verify_terminal",
      traceId: ctx.traceId,
      severity: "info",
      fields: [`reason:${reason}`],
    });
    return respond({ error: "session_invalid", reason }, 401, { cookie: clearReferenceCookie() });
  });
}

async function handleRevoke(
  req: Request,
  ctx: AuditedRequestContext,
  store: ReturnType<typeof createSessionStoreQueries>
): Promise<Response> {
  // Prove possession before revoking: a full verify (cookie + DPoP proof). A stolen cookie alone cannot
  // revoke, and a nonce-less request gets the normal handshake.
  const reference = readReferenceCookie(req);
  const result = await verifySessionEdge(verifyDeps(store), {
    reference,
    proof: req.headers.get(DPOP_HEADER),
    method: req.method,
    url: expectedHtu(req),
    requireNonce: true,
  });

  if (result.ok) {
    const parsed = parseReference(reference);
    if (parsed.ok) await store.revokeSession(parsed.value.lookupId, "self");
    void auditEdgeEvent(getAdminClient(), {
      fn: FN,
      event: "auth_session_revoked",
      table: "auth_sessions",
      userId: result.value.userId,
      traceId: ctx.traceId,
      severity: "info",
      fields: ["reason:self"],
    });
    return respond({ status: "revoked" }, 200, { cookie: clearReferenceCookie() });
  }

  // Already invalid (terminal) → revoke is an idempotent no-op: clear the cookie and report success.
  return respondToVerifyFailure(store, reference, result.error, () =>
    respond({ status: "revoked" }, 200, { cookie: clearReferenceCookie() })
  );
}

const route = async (req: Request, ctx: AuditedRequestContext): Promise<Response> => {
  const preflight = handleCors(req);
  if (preflight) return preflight;
  if (req.method !== "POST") return respond({ error: "method_not_allowed" }, 405);

  // HARD inertness gate: with the cutover flag OFF (today's state), the endpoint does nothing. The admin
  // client is read-only here and matches the flag reader's minimal shape (narrowing avoids the fully-typed
  // SupabaseClient's deep builder instantiation under the edge type-check).
  const flagOn = await flagEnabled(
    getAdminClient() as unknown as FeatureFlagClient,
    AUTH_SESSION_FLAG_KEY,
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
  const op = (body as { op?: unknown } | null)?.op;
  const store = createSessionStoreQueries(getAdminClient());

  switch (op) {
    case "create":
      return handleCreate(req, ctx, store);
    case "verify":
      return handleVerify(req, ctx, store);
    case "revoke":
      return handleRevoke(req, ctx, store);
    default:
      return respond({ error: "unknown_op" }, 400);
  }
};

// The audit wrapper must wrap the ENTRYPOINT directly (arch-gate check-edge-audit-wrapper-coverage): the
// top-level handler Deno.serve runs is `withAuditWrapper(FN, route)`, so no request can run unaudited. The
// serve side-effect is guarded so node tooling can read this module without a Deno global.
if (typeof Deno !== "undefined") Deno.serve(withAuditWrapper(FN, route));
