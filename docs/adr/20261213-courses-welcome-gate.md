# 20261213 — `/courses` re-gated for welcome-incomplete members (reconciling public access with the mandatory gate)

- Status: Accepted
- Date: 2026-12-13
- Deciders: product owner (mdenner), engineering
- Scope: `src/pages/CoursesRoute.tsx` (route branch) + `e2e/welcome-flow/gate.e2e.ts` (one over-broad matcher). No schema / auth-layer / public-page change.
- Supersedes: nothing. Refines **20261009-welcome-flow-gate** (the mandatory gate) and **20261118-public-classes-pages** (public `/courses`), which were in latent conflict.

## Context

Two accepted decisions collided, and nothing reconciled them:

- **20261009-welcome-flow-gate** — the Welcome Flow is **mandatory** on every authenticated route:
  a welcome-incomplete member is redirected to `/welcome`, "no bypass" (a hard launch merge-blocker,
  §16/§17). It is enforced at the `ProtectedRoute` seam.
- **20261118-public-classes-pages** (PR #505) — to let logged-out visitors see the catalog, `/courses`
  was moved **out** of `ProtectedRoute` into `CoursesRoute`, which branches: `user ? <TrainingPage/> :
<PublicCoursesPage/>`.

Moving `/courses` out of `ProtectedRoute` silently removed it from the gate. So a signed-in member who
had **not** completed the mandatory flow could open `/courses` and get the full member `TrainingPage`,
never redirected to `/welcome` — a real lockout-safety invariant break (an authed surface outside the
gate). The `@reliability` e2e test `e2e/welcome-flow/gate.e2e.ts:85` ("no bypass — a second authed route
also redirects the incomplete user", which navigates to `/courses`) correctly caught it; it had been
latent because e2e runs only on PRs, and PR #562 was the first to exercise current `main` against a
seeded backend. On `main` since #505 (2026-11-18).

```tsx
// ❌ the bypass — /courses serves the authed member page with no gate
export default function CoursesRoute() {
  const { user, loading } = useAuth();
  if (loading) return <RouteSpinner />;
  return user ? <TrainingPage /> : <PublicCoursesPage />; // incomplete member reaches TrainingPage
}
```

Fixing this by putting `/courses` back under `ProtectedRoute` is wrong: that would also gate the
anonymous branch and break the public-access decision. The gate must apply to the **authed branch only**.

## Decision

Keep `/courses` public for anonymous visitors, and re-apply the mandatory gate to its **authenticated**
branch inside `CoursesRoute`, mirroring `ProtectedRoute`'s exact handling of the pure
`welcomeGateDecision` (`wait → spinner`, `retry → WelcomeGateRetry` (never bypass), `redirect →
/welcome`, `allow → TrainingPage`). The gate hook is read-only and stays outside the frozen auth layer.

```tsx
// ✅ authed branch honors the same gate; anon branch is never gated
const { user, loading } = useAuth();
const welcomeGate = useWelcomeGate(); // reads auth + path only (rules of hooks: called unconditionally)
if (loading) return <RouteSpinner />;
if (user) {
  if (welcomeGate.kind === "wait") return <RouteSpinner />;
  if (welcomeGate.kind === "retry") return <WelcomeGateRetry />;
  if (welcomeGate.kind === "redirect") return <Navigate to={welcomeGate.to} replace />;
  return <TrainingPage />;
}
return <PublicCoursesPage />;
```

Considered and rejected:

- **Put `/courses` back under `ProtectedRoute`.** Rejected — it would gate the anonymous branch and undo
  20261118 (logged-out visitors could no longer see the catalog).
- **Accept the bypass and re-point the test** to a still-protected route. Rejected by the owner — the
  "no bypass" invariant is a hard lockout-safety SLO, not a carve-out; an un-gated authed member surface
  is a real defect, so it is closed, not documented away.

Separately, the same test file carried an **over-broad assertion** (`gate.e2e.ts:81`) that flagged _any_
`link` named `/skip/i`, which matched `AppLayout`'s global WCAG 2.4.1 "Skip to main content" skip-nav —
a required accessibility affordance, not a skip-the-flow control. The matcher is tightened to exclude the
skip-to-main-content nav while still catching a genuine skip-the-flow link. This is a test-side defect
fixed in the test (the app behavior — no skip/close in the flow shell — is correct).

## Consequences

- The "no bypass" invariant now holds at `/courses` too: a welcome-incomplete member is redirected to
  `/welcome`; a completed member still gets `TrainingPage` (the §4.11 re-entry surface); an anonymous
  visitor still gets the public catalog. The public-access feature (20261118) is preserved.
- Proven: the two previously-red `gate.e2e.ts` tests (`:81` skip-link, `:85` `/courses` redirect) go
  green, and `src/test/ui/CoursesRoute.test.tsx` gains covering unit cases for every gate branch
  (allow / redirect / retry / wait) plus the anon and loading branches, so a future regression that
  re-opens the bypass fails loudly.
- `/courses` is now a second consumer of the gate decision outside `ProtectedRoute`. The gate logic
  stays single-sourced in the pure `welcomeGateDecision` / `useWelcomeGate`; only the consumption is
  duplicated (two seams), which is acceptable because `/courses` genuinely needs a public branch that
  `ProtectedRoute` cannot express. If a third such split-surface route appears, extract a shared
  "gated-or-public" wrapper rather than copying the branch a third time.
- Limitation: closing the client-side bypass does not add a server-side check — the member data under
  `TrainingPage` is still protected by its own RLS/service authorization; this gate is an onboarding
  routing invariant, not an authorization boundary, and is not claimed as one.
