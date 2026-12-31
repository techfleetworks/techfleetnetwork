// Cache audience for an AUTH-AWARE public gateway read (ADR 20261218).
//
// The responses from the gateways that import _shared/public-visibility.ts
// (public-project-openings, public-project-detail, public-class-detail) differ by
// whether a member token was sent: authed-only fields (application counts, project
// phase, client kind/status, cohort status/capacity/timezone) are present for a
// member and absent for an anon visitor. So a member and an anon visitor must never
// share one React Query cache entry — otherwise a browse-then-login transition could
// serve the stale anon payload (zero counts), the #505 symptom this ADR closes.
//
// The token's PRESENCE is what the gateway keys on, not WHICH member, so "member" vs
// "anon" is the correct granularity (not per-user-id, which would fragment the cache
// for no gain). Auth-INVARIANT gateways (public-courses, public-classes) deliberately
// do NOT use this — their payload never varies by auth, and adding the segment would
// only cause needless refetches.
//
// Convention: consumers append this segment LAST in the query key
// (e.g. ["public-project-detail", projectId, audience]) so existing prefix-based
// invalidations (["public-project-detail", projectId]) keep matching both audiences.
import { useAuth } from "@/contexts/AuthContext";

export type GatewayAudience = "member" | "anon";

export function useGatewayAudience(): GatewayAudience {
  const { user } = useAuth();
  return user ? "member" : "anon";
}
