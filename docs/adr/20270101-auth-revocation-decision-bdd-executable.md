# ADR 20270101 — Extract the server revocation verdict as a pure decision and make its @security scenarios executable

**Status:** Accepted (2027-01-01). Realizes Feature 5.2 "End a member's sessions" Task 3 (revocation checked every request, tested: revoke → refuse) at the BDD-execution layer. Relates to ADR 20261106-server-side-session-revocation (the enforcement) and ADR 20261110 (the cucumber runner).

## Context

Server-side session revocation (SEC-1 / RH1) is enforced in the Deno edge helper
`requireAuthenticatedRequest` (`supabase/functions/_shared/request-auth.ts`): on every
authenticated edge call it derives the token's issued-at, calls `is_session_revoked`, and
refuses a revoked (401), indeterminate (503), or unverifiable (401) request.

The three `@security` scenarios in `supabase/functions/_shared/session-revocation.feature`
were committed `@pending` — "step defs not yet wired (needs Deno + Supabase auth)". Two of
them describe the read-path verdict, but that verdict was **inline** in a Deno helper that
imports `npm:@supabase/supabase-js@2` and Deno-only modules, so it could not be imported by
the repo's Node cucumber runner. Copying the 401/503 mapping into a test would make the test
**non-discriminating** — a copy stays green even if the shipped decision regresses. So the
scenarios stayed unexecuted, and nothing proved the edge path returns 401/503 end-to-end
(the unit tests only covered `issuedAtIsoFromClaims`).

## Decision

1. **Extract the verdict as a pure, runtime-agnostic decision.** `decideRevocation`
   (`supabase/functions/_shared/revocation-decision.ts`) maps `{ issuedAtIso, revoked,
revokeError }` → missing-iat (401) / indeterminate (503) / revoked (401) / authenticated,
   preserving the exact precedence and fail-closed behavior. It has **no** Deno/`npm:`/web
   imports, so both the Deno edge adapter and the Node cucumber step defs import the **same**
   decision — one owner, no second copy to drift.
2. **The edge adapter keeps the IO.** `requireAuthenticatedRequest` reads the claims, calls
   the RPC (only when a usable issued-at exists, unchanged), emits the audit row, and builds
   the Response — now routing the branch choice through `decideRevocation`. Behavior is
   identical (same statuses, bodies, audit reasons/severities).
3. **Add a backward-compatible test seam.** An optional `options.userClient` lets a test
   inject a fake user-scoped client; production call sites omit it, so the default
   (`getUserClient`) is unchanged. This lets `request-auth.test.ts` prove the edge path
   returns 401/503/context end-to-end without real Supabase env — closing the gap that made
   the feature `@pending`.
4. **Wire the two read-path scenarios executable;** the third stays `@pending`. The
   "raw `admin.signOut` is not the mechanism" scenario is a write-path / mechanism-identity
   invariant owned by the discriminating guard `check-session-revocation-enforced.mjs`
   (Rules A+B) + its smoke test; asserting it at the read-decision layer would be wrong-layer.

## Alternatives considered

- **Copy the 401/503 mapping into the cucumber step defs.** Rejected: a copy is
  non-discriminating — it cannot catch a regression in the shipped decision, the exact
  false-green `verifiable-quality-gates` forbids.
- **Stand up real Supabase + Deno in CI to run the scenarios.** Rejected: slow and flaky —
  the opposite of "structurally impossible to fail"; it would weaken the gate, not harden it.
- **Assign the owner's AUTH-BDD ids and wire all of Feature 5.2 (36 scenarios) now.**
  Rejected for this slice: 5.2 is at Technical-Requirements stage and the AUTH-BDD ids are an
  owner assignment. This feature lives in `_shared/` (not the `auth-rebuild/` module), so it is
  outside the AUTH-BDD-id traceability regime and lands honestly as execution-layer proof.
- **Full dependency injection of `requireAuthenticatedRequest`.** Rejected as over-scoped: one
  optional `userClient` seam is the minimal change that makes the security path testable.

## Consequences

- The revoked / indeterminate / unverifiable mapping is now single-sourced and proven by
  discriminating tests at the layer that owns it: `decideRevocation` (Deno unit + Node
  cucumber `@security`), and the edge wiring (Deno integration via the injected client).
  Deleting the revoked branch reds a test; the existing guard keeps the RPC call present.
- Two `@security` scenarios move from `@pending` to executable (feature status → partial);
  `features/bdd-index.json` is regenerated to match.
- **Not closed by this slice** (honest limit): the other 33 Feature-5.2 scenarios, the admin
  end-all-sessions flow, and the owner's AUTH-BDD id assignment (acceptance criteria 1 and 5)
  remain for when 5.2 is opened at its Technical-Requirements stage. This is execution-layer
  proof of the edge-enforcement behavior, not "5.2 done".
