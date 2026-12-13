# 20261213 — Auth rebuild: the Google sign-up command (Feature 2.3 + 2.4 Google-path, PR 11)

- Status: Accepted
- Date: 2026-12-13
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — "2.3 Sign up with Google" (Build Order 20, 30 owned scenarios) and the
  Google-path scenarios of "2.4 Sign up safety checks on the server" (0104/0120/0124/0131/0180/0184/0662/1186);
  Use Cases, BDD, and Flow Charts (the owned scenarios); Decision Tracking D-46, D-43, D-12, D-18, D-45,
  D-57, D-58, D-76.
- Related: 20261212-auth-rebuild-signup (the email sign-up command — PR 10 — that this PR 11 reuses — the
  shared safety predicates `requiredConsentMet` / `stripPrivilegedFields` and the signup messages/events),
  20261208-auth-rebuild-feature-1.1-settings-as-code (the `oauth.attemptLifetimeMinutes` setting this adds and
  consumes via `OAUTH_ATTEMPT_LIFETIME_MS`), 20261208-auth-rebuild-reason-codes (the closed 19-code list this
  maps to without growing), 20261118-auth-data-access-bff-dpop (the D-43 device-bound session this issues on an
  existing-member sign-in), 20261108-auth-activity-log + 20261207-auth-activity-log-foundation (the `event`
  surface D-65 writes to; the 6 owed Feature-1.14 Google observability scenarios de-pend to the realization
  program here), 20261206-auth-rebuild-test-cutover (the executable-BDD contract this adds to),
  20261208-auth-rebuild-ports-and-adapters (the `google-oauth.port` this declares as an interface).

## Context

Google sign-in today runs the **implicit** flow in the browser: the browser trades the authorization code and
holds a token, and a return link can be replayed from another device. That is the L-3 finding and the root of
the account-takeover that exposed **61 of 2,273** accounts (D-12): a Google identity could auto-link to an
account whose email no one had proven. Separately, a Google sign-up historically skipped the sanctions, age,
and consent checks the email path runs — the same NEW-SEC-5 gap the email command closed server-side.

Ticket 2.3's prose still reads "waits on owner decision D-46," but **D-46 was decided (owner, 2026-11-08)** —
see "Stale ticket prose," below. The decided shape:

- **D-46 — server-side PKCE.** The auth service runs the OAuth authorization-code exchange with PKCE, keeps the
  `code_verifier` server-side, **binds the `state` to the browser that started the flow**, and the browser
  **never** calls `exchangeCodeForSession`. The implicit flow is off. This designs CSRF out: an attacker's
  device has no matching verifier, so a stolen code cannot be traded (0471/0999).
- **D-43 — opaque device-bound session.** A successful existing-member sign-in issues an opaque, device-bound
  session reference (Authorization header, not a token in the browser), not a cookie — CSRF-by-design.
- **D-12 — never auto-link to an unconfirmed account.** A Google identity is never auto-linked to an account
  whose email is unproven; a new Google member is sent to the joining questions and makes a fresh account.
- **D-18 — same consent + safety on every path.** A Google sign-up answers the **same** joining questions and
  consent and passes the **same** server safety checks (sanctions fail-closed D-58, age 18+ D-57) as the email
  sign-up, enforced on the server. **D-45** — the new account is always the member role; Google data (a `role`
  claim or an injected `role` field) can never set a role.

## Decision

Build Feature 2.3 (and 2.4's Google-path safety) **contract-first + inert**, exactly as the email command
(PR 10) was: a **pure domain decider** proven by vitest units and driven identically by executable BDD, with
the edge orchestrator, the React return page, and the session store deferred to a realization slice.

The decider has **two legs** (`src/features/auth-rebuild/domain/signup/google-decider.ts`):

1. `decideGoogleReturn` — the OAuth **return** leg. Over the server-resolved outcomes (state/single-use/
   PKCE-verifier guard, freshness computed from an injected `now`, the code exchange, the verified email, and
   the D-12 identity resolution), first-fail and security-first: it **refuses** a CSRF/old/foreign/empty return
   or an unverified/absent email, **signs in** an existing confirmed member (device-bound session), or **sends a
   new member to the joining questions with NO session** (NEW-SEC-5 — the return page cannot make an account).
2. `decideGoogleFinishJoining` — the joining-questions **finish** leg. It runs the **same** safety gates as the
   email command by **reusing** the shared predicates (`requiredConsentMet`, `stripPrivilegedFields`) and the
   email flow's messages/events — not a second copy — and creates the account + consent + device-bound session
   only on a clean pass; the role is always member (D-45).

**Reuse, not duplication.** Because the finish leg must run the _same_ safety checks as email sign-up (D-18),
it **extends PR 10's shared predicates instead of copying them**. PR 10 (#559) merged to `main` on 2026-12-13,
so those predicates are in `main` and this PR branches off the updated `main` (it was authored stacked on PR
10's branch while that PR was open, then rebased onto `main` once it merged). `stripPrivilegedFields` is
parameterized with the command's own allow-list (the email set stays the default; the Google joining leg passes
`ALLOWED_GOOGLE_JOIN_FIELDS`) — one strip implementation, two allow-lists.

**The OAuth contract.** `domain/ports/google-oauth.port.ts` declares the two server operations D-46 needs
(`startSignIn`, `resolveReturn`) as an interface; the adapter (edge function + session store) is the realization
slice. `resolveReturn` returns the raw server-verified **signals** of a return (state-matched, code-used,
verifier-found, exchange, email, account), which the orchestrator collapses into the decider's resolved outcomes
— the same object-shaped-port → flat-decider-enum split the sanctions screen uses. A CSRF/old/foreign return is
a **normal** `Ok` result whose signals the decider refuses; `Err` is reserved for a true infrastructure failure
carrying one closed-list `ReasonCode`.

**Message/event/reason vocabularies (three homes, as the email flow).** `google-messages.ts` adds the three
Google member codes (`M-LINK-INVALID`, `M-GOOGLE-ERROR`, `M-GOOGLE-CANCEL`) and reuses the email flow's
`M-SAFETY-BLOCK` / `M-CONSENT-NEEDED` / `M-SERVER-ERROR`; the D-65 Google events (IDENT-shaped, no secret/token/
raw-email); and the **deliberately partial** closed-reason mapping — a CSRF refusal (`M-LINK-INVALID`) and a
user cancel (`M-GOOGLE-CANCEL`) have no honest fit in the closed 19-code KPI list, so they carry `null` and are
tracked by their activity event, never forced onto a wrong code. Where Notion names one concept two ways
(`google_state_mismatch` ≡ `oauth_state_mismatch`, `google_exchange_failed` ≡ `oauth_exchange_failed`), the
decider emits one canonical event and a reviewed synonym map collapses the scenario spelling (non-lossy).

**Inertness.** The decider, messages, and port are imported by **no production module**; there is no live Google
flow for users. There is no `google` cutover flag today — the realization slice will choose a flag (a candidate
is reusing `auth_signup`/`auth_signin`, or a new `oauth_google` key) in its own ADR. A key with no DB row
resolves OFF, so even once wired the flow stays dark until ramped.

## Scope of what is executable vs deferred

Executable now in `flows/google-oauth.feature` (35 scenarios, driven by the decider): 2.3's return-leg CSRF/
OAuth/identity scenarios and finish-leg safety scenarios, plus 2.4's eight Google-path safety scenarios. Deferred
(committed `@pending`, tracked in the requirement map):

- `auth-google-realization` **program** — the browser/edge realization: the React return page hardening (1000:
  strip the code from the URL, no referrer, no outside script), the joining-draft persistence after a tab close
  (0112), faithful Google-name storage (0113), and the admin auth-events view that displays the emitted Google
  events (Feature 1.14: 0106/0119/0141/0170/0206/0268). These are not pure domain decisions.
- **D-76 decision** — 0173 (notice-version change on a repeat Google sign up) is owner-scoped **out of scope**
  now; the initial consent at sign up (D-18) still applies.

## Config item (owner-confirmed)

`oauth.attemptLifetimeMinutes` (the freshness window for 0474/0475) is pinned at **10 minutes**, **owner-confirmed
2026-12-13**. The _existence_ of a bounded, browser-bound window is decided (D-46); the exact minutes was a tunable,
now settled at 10. It is config-as-code in the one registry (`OAUTH_ATTEMPT_LIFETIME_MS`), read by the decider,
never a literal — so any future change is a one-line edit. It was surfaced to the owner rather than silently chosen;
it does not block the contract.

## Stale ticket prose (flagged)

Ticket 2.3's body still says it "waits on owner decision D-46," but the Decision Tracking page records **D-46 as
DECIDED (owner, 2026-11-08)**. This PR builds to the decided architecture; the ticket prose should be refreshed.
Flagged to the owner/parent session; no code depends on the stale sentence.

## Consequences

- **Good.** CSRF and stolen-code replay are designed out (server-side PKCE + device binding), the account-
  takeover class is closed (D-12), and a Google sign-up can no longer skip the server safety checks (NEW-SEC-5)
  — all proven as executable regressions, not prose. The email and Google paths share one safety implementation,
  so they cannot drift.
- **Cost / follow-up.** PR 11 branches off `main` (PR 10 merged 2026-12-13). The realization slice
  (edge orchestrator, return page, session store, admin events view) remains; the cutover-flag choice is its ADR.
  Until then the flow is dark. (`oauth.attemptLifetimeMinutes` is settled: 10 min, owner-confirmed 2026-12-13.)
- **Security bar held.** One Supabase client; no RLS/validation/types weakened; the closed reason-code list is
  not grown; no secret stored in the registry (the Google client id/secret stay in Vault, D-4).
