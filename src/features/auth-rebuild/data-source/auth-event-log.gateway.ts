/**
 * auth-event-log.gateway — the one client seam that records an auth activity event (Feature 1.14).
 * Every later rebuild flow (PRs 2.x/3.x) emits its events through here; this is the only client path
 * to `public.auth_activity_log`.
 *
 * WHY AN EDGE CALL, NOT A DIRECT RPC (data-ownership + no-silent-drop, TR-6):
 * `public.record_event` is service-role only, so a browser `supabase.rpc(...)` would be rejected and
 * the event lost. The write therefore goes browser -> `record-auth-activity` edge fn (service role)
 * -> record_event -> auth_activity_log. `invokeEdge` attaches the `x-trace-id` the edge fn uses as
 * the server-trusted `request_id`, so one id threads client -> edge -> db (TR-3).
 *
 * BEST-EFFORT, BUT NEVER SILENT (TR-6): recording is observability, so it must never throw into an
 * auth flow. A failed write is REPORTED via the logger (not swallowed), then the flow continues.
 *
 * Layer: data-source (ADR 20261106) — the only I/O layer. It imports no request/response/session/
 * cookie; callers pass plain data. The event SHAPE + validation live in the domain schema it imports.
 */
import { invokeEdge } from "@/lib/edge/invokeEdge";
import { createLogger } from "@/services/logger.service";
import {
  authActivityRequestSchema,
  toAuthActivityRequest,
  type AuthActivityEvent,
  type AuthActivityRequest,
} from "@/features/auth-rebuild/domain/activity-log/auth-activity.schema";

export type {
  AuthActivityEvent,
  AuthActivityFlow,
  AuthActivityOutcome,
} from "@/features/auth-rebuild/domain/activity-log/auth-activity.schema";

const log = createLogger("auth-activity-gateway");

/**
 * Record one auth activity event. Best-effort: resolves even on failure (the failure is reported,
 * never thrown into the flow). Returns `true` when the write was acknowledged, `false` when it was
 * reported-and-dropped — so a caller may observe the drop, but ignoring the result is safe.
 */
export async function recordAuthActivity(e: AuthActivityEvent): Promise<boolean> {
  const body: AuthActivityRequest = toAuthActivityRequest(e);
  try {
    await invokeEdge<{ ok?: boolean }, AuthActivityRequest>("record-auth-activity", {
      body,
      bodySchema: authActivityRequestSchema,
      // The gateway owns the single report (log.error below), so invokeEdge does not also report.
      silentReport: true,
    });
    return true;
  } catch (err) {
    // Reported, not swallowed (TR-6): log.ERROR so the logger's reporter bridge forwards it (only
    // error-level is forwarded) — a warn would reach the browser console only and be effectively
    // silent. Best-effort stays intact: we return false and never throw into the auth flow. The
    // logger redacts metadata; we log flow/event/outcome for triage but never the email or any value.
    log.error(
      "record",
      "auth activity write dropped (reported, non-fatal)",
      { flow: e.flow, event: e.event, outcome: e.outcome ?? "start" },
      err
    );
    return false;
  }
}
