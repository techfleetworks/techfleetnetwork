// Shared owner of "is Fleety's Figma credential alive, and what happens when it isn't". ONE place so
// the review coach (fleety-review), the in-chat review path (techfleet-chat), and the proactive
// readiness probe (environment-readiness) agree on three things:
//   (a) the HONEST member-facing reason — it's our dead token, not the member's board/sharing;
//   (b) how the outage is signalled to ops (a loud ops_events alert);
//   (c) how we check the token WITHOUT a board (GET /v1/me, no member input → no SSRF surface).
//
// WHY THIS EXISTS (tal-9000): the Figma personal access token expired. The read failed, but the
// failure was indistinguishable from "member didn't share the board" — so members were told to fix
// their sharing (wrong), ops got no signal, and the token stayed dead. This module makes that failure
// LOUD and HONEST, and lets readiness catch an expired token before a member ever hits it. The token
// is never placed in a note, an alert payload, a log line, or any returned text.

/** Figma token names, in precedence order. The single definition of "which env var is the token". */
export function getFigmaToken(): string | undefined {
  return Deno.env.get("FLEETY_FIGMA_TOKEN") || Deno.env.get("FIGMA_TOKEN") || undefined;
}

/**
 * Model/member-facing reason when a Figma READ failed because OUR token is dead (expired/revoked) —
 * NOT because the board isn't shared. Deliberately NOT the "set your sharing" guidance (that blames
 * the member for our outage). Honest, warm, and always offers a path that works right now.
 */
export const FIGMA_AUTH_FAILURE_NOTE =
  "Fleety's Figma connection is temporarily down on our end — this is NOT a problem with your board " +
  "or its sharing settings. The team has been alerted. Paste the key text or describe the board and " +
  "I'll review it right now, or try the link again a little later.";

/**
 * Member-facing error body for the structured review endpoint (fleety-review) when the only material
 * was a Figma link we couldn't read because the token is dead. Same honest framing, endpoint-shaped.
 */
export const FIGMA_REVIEW_UNAVAILABLE_MESSAGE =
  "I can't open Figma right now — this is on our end (not your board or its sharing), and the team " +
  "has been alerted. Paste the key text or describe the board and I'll review it against the SPF.";

/** ops_events kind for a dead Figma credential. Lowercase/underscore to match the ops_events shape. */
export const FIGMA_TOKEN_ALERT_KIND = "fleety_figma_token_invalid";

/**
 * Minimal shape of the service-role client we need — just the record_event RPC. Structural so this
 * module doesn't drag in a supabase-js type and stays trivially unit-testable with a fake.
 */
export type EventRecorder = {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ error: unknown }>;
};

/**
 * Fire a LOUD, single ops alert that the Figma token is dead, via record_event → ops_events (the one
 * write path; a direct insert is banned by the arch gate / ADR-0060). Best-effort: a failed alert is
 * logged but NEVER thrown, so telemetry can't break the member's turn. `surface` says which Fleety
 * path hit it; `status` is Figma's HTTP code. No token is ever included in the payload.
 */
export async function emitFigmaTokenAlert(
  recorder: EventRecorder,
  ctx: { surface: string; status?: number; requestId?: string }
): Promise<void> {
  try {
    const { error } = await recorder.rpc("record_event", {
      p_sink: "ops_events",
      p_kind: FIGMA_TOKEN_ALERT_KIND,
      p_severity: "error",
      p_payload: {
        source: "fleety",
        surface: ctx.surface,
        status: ctx.status ?? null,
        request_id: ctx.requestId ?? null,
        detail:
          "Figma personal access token is expired/revoked — rotate FIGMA_TOKEN (Supabase secret).",
      },
    });
    if (error) {
      console.error("figma-health: ops alert emit failed", {
        err: error instanceof Error ? error.message : String(error),
      });
    }
  } catch (e) {
    console.error("figma-health: ops alert emit threw", {
      err: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Liveness result for the configured Figma token. `status` is Figma's HTTP code (0 = unreachable). */
export type FigmaTokenLiveness =
  { configured: false } | { configured: true; live: boolean; status: number };

/**
 * PROACTIVE check: is the configured Figma token actually accepted by Figma RIGHT NOW? Calls the
 * token-only endpoint GET /v1/me (no board, no member-supplied URL → no SSRF surface) under a bounded
 * timeout. `live` is true only on HTTP 200; 401/403 mean the token is dead (the tal-9000 outage),
 * caught here BEFORE a member hits it. Never throws and never returns the token.
 */
export async function checkFigmaTokenLive(timeoutMs = 8000): Promise<FigmaTokenLiveness> {
  const token = getFigmaToken();
  if (!token) return { configured: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch("https://api.figma.com/v1/me", {
      headers: { "X-Figma-Token": token },
      signal: controller.signal,
    });
    // Drain the body so the connection can close; we only care about the status code.
    await res.text().catch(() => "");
    return { configured: true, live: res.status === 200, status: res.status };
  } catch {
    // Network error / timeout — unknown, not proven "dead". Report not-live with status 0 so a monitor
    // can tell "token rejected (401/403)" apart from "couldn't reach Figma (0)".
    return { configured: true, live: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}
