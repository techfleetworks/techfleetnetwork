/**
 * The ONE client transport for the PUBLIC edge gateways reached by raw fetch. Three
 * of them are auth-aware (public-project-openings, public-project-detail,
 * public-class-detail — the gateways that import _shared/public-visibility.ts and
 * resolve an auth state); public-courses is auth-invariant but shares this transport
 * so the catalog has one fetch path and forwarding it a token is a harmless no-op.
 *
 * Why this exists — the #505 regression ("applied-people counts vanished"):
 *   Those gateways resolve an auth STATE from the Authorization bearer and return
 *   authed-only fields (per-project application counts, project.phase, client.kind,
 *   cohort status/capacity/timezone) ONLY to "authenticated". By design they
 *   FAIL-SAFE to "anon" on a missing/invalid token (owasp: a forged token can never
 *   widen the response) — so a client that forgets to send the member's token does
 *   not get an error, the authed-only fields just SILENTLY become empty. PR #505
 *   added that server-side gate but the hand-rolled client fetches still sent only
 *   the anon apikey, so every signed-in member's application counts dropped to zero.
 *
 * This helper is the single place that builds those request headers. It ALWAYS
 * forwards the signed-in member's bearer token when a session exists, and sends
 * nothing extra when the caller is anonymous — so the same call is correct on both
 * the public (logged-out) and member surfaces: anon gets the §6 anon set, a member
 * gets the anon set PLUS the authed-only extras, with no per-call-site decision to
 * forget.
 *
 * Enforcement: a raw `fetch("…/functions/v1/public-…")` to one of these gateways is
 * forbidden by the arch-gate rule "auth-aware public gateway reads go through
 * publicGatewayFetch" (arch-gate.config.json). New gateway reads MUST come here so
 * the token-forwarding decision stays single-sourced and can never silently regress.
 *
 * Transport note (ADR-0071): these gateways keep hand-rolled CORS and cannot yet
 * move to invokeEdge (their preflight does not allow invokeEdge's x-trace-id without
 * a coordinated edge redeploy), so this stays on raw fetch. It owns header
 * construction + token forwarding only; each caller keeps its own response/ok/error
 * and timeout handling and may pass an AbortSignal via `init.signal`.
 *
 * The session is read through `getSessionSafe` (the one sanctioned reader,
 * `auth-invariants/no-direct-supabase-auth`): it coalesces/caches reads and retries
 * GoTrue Web Locks contention in one place, and reports+recovers to `null` on a
 * transient fault — which here means a clean degrade to the anon set rather than a
 * thrown read, the same fail-safe the gateway itself applies server-side.
 */
import { getSessionSafe } from "@/lib/auth/session-port";

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string;
const PUBLISHABLE_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;

/**
 * Fetch an auth-aware public gateway by its function path.
 *
 * @param functionPath the edge function name and any query string, e.g.
 *   `"public-project-openings"` or `"public-class-detail?slug=foo"` — NOT a full URL.
 * @param init standard fetch init; `headers` here are merged last, and `signal`
 *   (for a caller-owned timeout) is passed straight through.
 */
export async function publicGatewayFetch(
  functionPath: string,
  init: RequestInit = {}
): Promise<Response> {
  // Read the live session every call: a member may sign in/out between reads, and a
  // stale captured token would re-introduce the silent-anon degrade this helper exists
  // to prevent. getSessionSafe caches/coalesces the read, so this is not a per-call cost.
  const session = await getSessionSafe();

  const headers: Record<string, string> = {
    apikey: PUBLISHABLE_KEY,
    "Content-Type": "application/json",
    // Forward the member's token ONLY when a session exists. Absent token → the
    // gateway resolves "anon" and returns the public set (correct for logged-out).
    ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };

  return fetch(`${SUPABASE_URL}/functions/v1/${functionPath}`, { ...init, headers });
}
