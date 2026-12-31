# 20261218 — Auth-aware public gateway reads forward the member token through one helper

- Status: Accepted
- Date: 2026-12-18
- Deciders: product owner (mdenner), engineering
- Scope: `src/lib/edge/publicGatewayFetch.ts` (new single transport), its three callers
  (`src/pages/ProjectOpeningsPage.tsx`, `src/services/project.service.ts` `getProjectDetailPublic`,
  `src/hooks/use-public-catalog.ts` `getJson`), and one new mechanical arch-gate rule. No schema,
  no edge-function, and no auth-layer change.
- Refines: **20261116-public-visibility-strategy** (the server-side §6 field Strategy) and
  **20261118-public-classes-pages / PR #505** (which added the auth-aware gate that this reconciles
  with the client transport). Relates to **ADR-0071** (why these gateways stay on raw fetch, not
  invokeEdge).

## Context

The auth-aware public gateways (`public-project-openings`, `public-project-detail`,
`public-class-detail` — the three that import `_shared/public-visibility.ts`) resolve an **auth
state** from the `Authorization` bearer and return authed-only fields — per-project **application
counts**, `project.phase`, `client.kind`, cohort `status/capacity/timezone` — ONLY to an
`"authenticated"` caller. (`public-courses` shares the client transport but is auth-invariant — its
course/lesson outline is identical for anon and members — so it is deliberately out of the rule.) By security design
(`resolveAuthState`, owasp) they **fail-safe to `anon`** on any missing/invalid token: a forged
token can never widen the response.

PR #505 (2026-11-18) moved that gate server-side. But the client callers were hand-rolled `fetch`es
that sent only the anon apikey and **never forwarded the signed-in member's session token**:

```ts
// ❌ the #505 regression — a member page fetching an auth-aware gateway with no bearer token.
// The server sees no token → resolves "anon" → returns an EMPTY applicationStats, with NO error.
const res = await fetch(`${supabaseUrl}/functions/v1/public-project-openings`, {
  headers: { apikey: anonKey, "Content-Type": "application/json" },
});
```

Because the gateway fails safe rather than erroring, the symptom was silent: every open project on
the signed-in member's `/project-openings` page showed **no applied-people count** (always zero), and
the detail page's "Applications Submitted" figure did the same. Nothing logged, nothing threw — the
member page had regressed to the anon field set. `use-public-catalog`'s own types even promise members
authed-only cohort extras (`PublicCohort.status/capacity/timezone`) that its apikey-only fetch could
never deliver. The defect class: **an auth-aware gateway read whose client transport forgets the
member token degrades silently to anon.** A per-call-site `headers` literal is the thing that gets
forgotten.

These gateways cannot yet move to `invokeEdge` (ADR-0071: their hand-rolled CORS preflight does not
allow `invokeEdge`'s `x-trace-id` without a coordinated edge redeploy), so the fix stays on raw fetch.

## Decision

Introduce **one** transport for every auth-aware public gateway read, `publicGatewayFetch`, and route
all callers through it. It is the single place that builds the request headers, and it **always**
forwards the member's bearer token when a session exists — and sends none when anonymous, so the same
call is correct on both the public and member surfaces:

```ts
// ✅ one owner forwards the member token; anon callers still get the §6 public set
export async function publicGatewayFetch(
  functionPath: string,
  init: RequestInit = {}
): Promise<Response> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const headers: Record<string, string> = {
    apikey: PUBLISHABLE_KEY,
    "Content-Type": "application/json",
    ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  return fetch(`${SUPABASE_URL}/functions/v1/${functionPath}`, { ...init, headers });
}
```

Make the regression **structurally impossible to reintroduce** with a mechanical arch-gate rule,
"Auth-aware public gateway reads go through publicGatewayFetch", which forbids a raw
`functions/v1/public-(project-openings|project-detail|class-detail)` URL anywhere in `src/**`
except the helper. A future hand-rolled gateway fetch (the exact shape that caused #505) fails
`npm run check:architecture` in CI before it can merge.

Considered and rejected:

- **Just add an `Authorization` header to each existing fetch.** Rejected — it fixes the three current
  call sites but leaves the next gateway caller free to forget again; the decision ("forward the member
  token") would live in N places, which is how it drifted in the first place.
- **Move these gateways to `invokeEdge`** (which auto-attaches the token). Rejected for now — ADR-0071:
  their CORS cannot carry `x-trace-id` without a coordinated, non-atomic edge redeploy. `publicGatewayFetch`
  is the raw-fetch stopgap that single-sources token forwarding today; migrating to `invokeEdge` later is
  a drop-in behind this one helper.

## Consequences

- A signed-in member again sees the real applied-people counts on `/project-openings` and the
  "Applications Submitted" count on a project detail page; `use-public-catalog`'s documented cohort
  extras now actually reach members. A logged-out visitor sends no token and still gets exactly the §6
  anon set — anon behavior is unchanged.
- Token forwarding for auth-aware gateways is single-sourced; a new gateway read goes through
  `publicGatewayFetch` or it does not pass the gate. Proven by discriminating fixtures in
  `src/test/smoke/arch-gate.smoke.test.ts` (AG-020..023: fires on the raw gateway URL, quiet on the
  helper form and in the helper file) and by `src/test/lib/publicGatewayFetch.test.ts` (forwards the
  bearer when a session exists, omits it when anon).
- The gate rule covers all three auth-aware gateways by name. A gateway added later that imports
  `_shared/public-visibility.ts` must be added to the rule's alternation — and that is no longer a
  "remember to" step: `src/test/smoke/arch-gate-auth-gateway-coverage.smoke.test.ts` fails CI if the
  rule's named set ever drifts from the set of gateways that actually resolve an auth state, so a new
  auth-aware gateway cannot ship uncovered (judge-arch review, finding #1).
- Auth-varying reads are cached per audience (judge-arch review, finding #2). All **three** auth-aware
  client reads — `usePublicProjectOpenings` and `usePublicClassDetail` (catalog) and
  `usePublicProjectDetail` (`src/hooks/use-project.ts`) — add a `"member"`/`"anon"` segment to their
  React Query key via the shared `useGatewayAudience` hook (`src/hooks/use-gateway-audience.ts`), so a
  member and an anonymous visitor can never share one cache entry — a browse-then-login transition can
  no longer serve the stale anon payload (zero counts). Granularity is token-PRESENCE, not per-user-id
  (the authed fields are the same for every member), and the auth-invariant gateways (`public-courses`,
  `public-classes`) deliberately omit the segment so they are not refetched needlessly. The segment is
  appended **last** so existing prefix invalidations keep matching both audiences — e.g. the apply page's
  `invalidateQueries(["public-project-detail", projectId])` still refreshes the member and anon entries.
  Pinned by `src/test/hooks/use-public-project-openings.test.tsx` ("keys the cache by audience…") and
  `src/test/hooks/use-gateway-audience.test.tsx` (the shared derivation + the detail key's
  invalidation-safe ordering).
- Limitation (not a security boundary): this is a **client transport** fix. The server remains the
  authority — it still fails safe to anon on a missing/invalid/expired token, and the authed-only
  fields are still gated server-side by `resolveAuthState`. This change does not widen anyone's access;
  it stops the client from under-sending the token it already holds. It is not claimed to change the
  authorization model.
