// @edge-public
// Feature 1.14 — the service-role write seam for the auth activity log.
//
// WHY THIS EXISTS (not a client-direct RPC): `public.record_event` is
// `GRANT EXECUTE ... TO service_role` only (REVOKEd from PUBLIC), so a browser
// client (anon/authenticated) CANNOT call it — a `supabase.rpc("record_event")`
// from the app would be rejected and the event silently lost. That is the exact
// no-silent-drop failure 1.14 forbids (TR-6). So the ONLY correct write path is
// browser -> this edge function (service role) -> record_event -> auth_activity_log.
//
// verify_jwt = false: auth-activity events fire before a session exists (e.g. a
// sign-in `start`/`failure`), mirroring `record-auth-event`. Hardened the same way:
// a strict flow/outcome allowlist, bounded + pattern-checked field VALUES (so a raw
// email can't be smuggled through a free-text field), and a payload size cap.
//
// IDENTITY IS SERVER-DERIVED, NEVER CLIENT-SUPPLIED (integrity): the row's actor is
// taken from the VERIFIED Authorization JWT when one is present, never from the request
// body — a `verify_jwt=false` endpoint must not let a caller attribute rows to any user.
//
// Correlation (TR-3): the request id is the `x-trace-id` the edge owns (via
// withAuditWrapper's ctx.traceId). It is a VALIDATED trace id — getOrCreateTraceId
// accepts a format-constrained client header or mints one — correlation-only, never an
// identity or a trust signal. No raw PII is stored: record_event hashes the email
// server-side (public._login_hash) and strips the raw address.
import {
  handleCors,
  jsonResponse,
  methodNotAllowed,
  parseJsonBody,
} from "../_shared/http.ts";
import { withAuditWrapper } from "../_shared/audit.ts";
import { getAdminClient, extractBearerToken, getUserClient } from "../_shared/admin-client.ts";

// Known rebuild flow names (D-5 build order). Bounded to keep cardinality and
// log-injection in check; an unknown flow is rejected, not stored as free text.
const ALLOWED_FLOWS = new Set<string>([
  "sign_in",
  "sign_up",
  "password_reset_request",
  "password_reset_confirm",
  "sign_out",
  "session_refresh",
  "startup",
  "mfa",
  "email_confirmation",
]);

const ALLOWED_OUTCOMES = new Set<string>(["start", "success", "failure"]);
const ALLOWED_SEVERITIES = new Set<string>(["info", "warn", "error"]);
const ALLOWED_CAUSES = new Set<string>(["system", "person", "external"]);

// Field VALUES are identifier-like, never free prose — so an email or a token cannot ride
// in `step`/`event`/etc. `upstream_code` is a touch looser (GoTrue codes vary) but still
// has no '@' and no spaces, so it cannot carry an email address.
const IDENT = /^[a-z0-9_.:-]{1,64}$/i;
const UPSTREAM = /^[A-Za-z0-9_.:+-]{1,128}$/;

const MAX_PAYLOAD_BYTES = 2048;

interface Body {
  flow?: string;
  step?: string;
  from_state?: string;
  to_state?: string;
  event?: string;
  outcome?: string;
  reason_code?: string;
  cause?: string;
  upstream_code?: string;
  email?: string;
  severity?: string;
}

/** A value matching `re`, trimmed, or undefined if absent/empty/off-pattern. Never throws. */
function matched(v: unknown, re: RegExp): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (t.length === 0 || !re.test(t)) return undefined;
  return t;
}

/** Derive the actor from a VERIFIED bearer, or null. Never trusts a client-supplied id. */
async function deriveActor(req: Request): Promise<string | null> {
  const token = extractBearerToken(req);
  if (!token) return null; // pre-session events have no bearer — anonymous actor
  try {
    // Bound the GoTrue round trip so a slow/hung identity service can never stall an event write
    // (this sink is best-effort; a missing actor is acceptable, a hang is not).
    const lookup = getUserClient(`Bearer ${token}`).auth.getUser();
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000));
    const result = await Promise.race([lookup, timeout]);
    if (!result || result.error || !result.data?.user?.id) return null;
    return result.data.user.id;
  } catch {
    return null; // never block an event on an identity lookup
  }
}

Deno.serve(
  withAuditWrapper("record-auth-activity", async (req, ctx) => {
    const cors = handleCors(req);
    if (cors) return cors;
    if (req.method !== "POST") return methodNotAllowed();

    let body: Body;
    try {
      body = (await parseJsonBody(req, MAX_PAYLOAD_BYTES)) as Body;
    } catch (e) {
      // parseJsonBody throws a Response (413 too-large, 415 wrong type) — surface its real
      // status, don't mask it as 400.
      if (e instanceof Response) return e;
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    if (body === null || typeof body !== "object") {
      return jsonResponse({ error: "invalid_body" }, 400);
    }

    const flow = matched(body.flow, IDENT);
    if (!flow || !ALLOWED_FLOWS.has(flow)) {
      return jsonResponse({ error: "flow_not_allowed" }, 400);
    }

    const event = matched(body.event, IDENT);
    if (!event) return jsonResponse({ error: "event_required" }, 400);

    // outcome/cause/severity validate against their small allowlists directly — a field that is
    // PRESENT but invalid is REJECTED (400), not silently coerced to a default (so a caller bug
    // like outcome:"fail ure" cannot be recorded as a misleading "start").
    const rawOutcome = typeof body.outcome === "string" ? body.outcome.trim() : "";
    const outcome = rawOutcome === "" ? "start" : rawOutcome;
    if (!ALLOWED_OUTCOMES.has(outcome)) {
      return jsonResponse({ error: "outcome_not_allowed" }, 400);
    }

    const rawCause = typeof body.cause === "string" ? body.cause.trim() : "";
    if (rawCause !== "" && !ALLOWED_CAUSES.has(rawCause)) {
      return jsonResponse({ error: "cause_not_allowed" }, 400);
    }
    const cause = rawCause === "" ? undefined : rawCause;

    const rawSeverity = typeof body.severity === "string" ? body.severity.trim() : "";
    if (rawSeverity !== "" && !ALLOWED_SEVERITIES.has(rawSeverity)) {
      return jsonResponse({ error: "severity_not_allowed" }, 400);
    }
    const safeSeverity = rawSeverity === "" ? "info" : rawSeverity;

    const actor = await deriveActor(req);

    // Build the payload record_event promotes to columns. request_id is the trace id the
    // edge owns (ctx.traceId) — never read from the body — so it cannot be set by a field.
    const payload: Record<string, unknown> = {
      request_id: ctx.traceId,
      flow,
      step: matched(body.step, IDENT),
      from_state: matched(body.from_state, IDENT),
      to_state: matched(body.to_state, IDENT),
      outcome,
      reason_code: matched(body.reason_code, IDENT),
      cause,
      upstream_code: matched(body.upstream_code, UPSTREAM),
    };
    // email rides through so record_event can hash it server-side (public._login_hash)
    // and strip the raw address; it is NEVER stored raw and NEVER logged here.
    const email = typeof body.email === "string" ? body.email.trim().slice(0, 320) : "";
    if (email) payload.email = email;
    // Drop undefined keys so the stored JSON bag stays clean.
    for (const k of Object.keys(payload)) {
      if (payload[k] === undefined) delete payload[k];
    }

    const admin = getAdminClient();
    const { error } = await admin.rpc("record_event", {
      p_sink: "auth_activity_log",
      p_kind: event,
      p_actor: actor,
      p_payload: payload,
      p_severity: safeSeverity,
      p_ref_table: "auth",
      p_ref_id: null,
    });
    if (error) {
      // Reported, not swallowed (TR-6): a failed write surfaces as a 5xx the caller sees,
      // and withAuditWrapper has already structured-logged the trace.
      console.error("[record-auth-activity] record_event failed:", {
        code: error.code,
        trace: ctx.traceId,
      });
      return jsonResponse({ error: "record_failed", traceId: ctx.traceId }, 500);
    }
    return jsonResponse({ ok: true, traceId: ctx.traceId });
  })
);
