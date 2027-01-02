# 20270102 — Auth rebuild: SEC-3 URL-fragment token strip (Feature 3.3, Task 6)

- Status: Accepted
- Date: 2027-01-02
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — Feature 3.3 "Sessions that last", Task 6 "Never take a session from the page address: ignore and remove login tokens after the # sign (SEC-3)". Decision Tracking D-43 (opaque server-owned session, no token in the browser), D-44 (CSRF designed out, explicit Authorization header).
- Related: 20261108-auth-sessions-hardened-c (the hardened-C model this serves), 20270101-auth-session-lifecycle-decision (the sibling pure session module this matches in shape), 20261207-auth-requirement-traceability (why the @security scenarios stay @pending), and the CI gate `check-auth-url-token-discipline.mjs` (#597) which keeps `detectSessionInUrl: false` in live code.

## Context

Audit finding SEC-3 is that login tokens can ride in the URL fragment. GoTrue's implicit OAuth grant
bounces a member back with `#access_token=…&refresh_token=…`, and the legacy layer
(`src/contexts/AuthContext.tsx`, the OAUTH-HASH-CONSUME block) **deliberately consumes** that hash by
calling `supabase.auth.setSession(...)` — it starts a session from the address. `[observed:
AuthContext.tsx OAUTH-HASH-CONSUME reads access_token/refresh_token from the hash and calls setSession]`

The rebuild's session is server-owned (hardened C, D-43): the browser holds only an opaque reference and
never a GoTrue token, and CSRF is designed out with an explicit Authorization header (D-44). So the
rebuild has **no reason to read the fragment** and must not: a token in the address must be ignored
(never start or replace a session) and removed before any log line, analytics beacon, or third-party
script can read it (AUTH-BDD-0469, 0470, 0508, 0743, 0830).

Two existing controls already touch this area and are **not** duplicated here:

1. `check-auth-url-token-discipline.mjs` (#597) is a CI gate over live code — it forbids
   `detectSessionInUrl: true`. It governs the Supabase client's own auto-consume; it does not itself
   strip a fragment at runtime. `[observed: the gate's single rule is DETECT_IN_URL_TRUE]`
2. The legacy `AuthContext` consume is the behaviour the rebuild **replaces**, not reuses.

There was no rebuild-layer module for this. `[observed: git grep over src/features/auth-rebuild found no
fragment/hash strip]`

## Decision

Add one pure domain module, `src/features/auth-rebuild/domain/session/strip-auth-fragment.ts`,
`planAuthFragmentStrip(rawHash)`, that:

- names the auth-token params present in a fragment (`access_token`, `refresh_token`, `provider_token`,
  `provider_refresh_token`, `id_token`, plus the grant metadata `token_type` / `expires_in` /
  `expires_at` that accompany them),
- returns `hadAuthTokens` (true only for the secret-bearing keys — the leak condition), `removedKeys`
  (names only, never values), and `cleanedHash` (the fragment with those params removed and every
  unrelated anchor or param preserved in order).

It is the **decision half only**: no I/O, no `window`, no session API. The bootstrap adapter (built when
the session flow cuts over, behind `auth_session`) applies `cleanedHash` via `history.replaceState` and,
by construction, never calls a session API with the removed values — the rebuild does not consume the
fragment at all.

Scope is held to the SEC-3 concern: it strips session-token params only. `type` (recovery),
`error`/`error_description`, and the PKCE `?code=`/`state` query params are **not** in its set — they
belong to the reset and sign-in flows, and over-reaching into them here would be guessing another
feature's shape.

## Alternatives considered

- **Strip in the bootstrap adapter (no pure module).** Do the detection and stripping inline where the
  app reads `window.location.hash`. Rejected: the SEC-3 rule (which keys are tokens) would then be
  untestable without a DOM, and the next reader of the fragment (a second entry point, a test harness)
  would re-implement it — the exact duplication-drift the four questions warn against. A pure decision
  module is testable in isolation and has one home.
- **Consume-and-discard (read the token, then wipe the address).** Mirror the legacy flow but drop the
  session it mints. Rejected: it still _reads_ a token from the address, so a bug or a reorder could let
  it start a session — it does not make SEC-3 structurally true. Detect-and-strip never feeds the value
  to any session API, so the guarantee holds by construction.
- **Strip every GoTrue param including `type`/`error`.** Rejected as over-reach: `type=recovery` belongs
  to the reset flow and `error`/`error_description` to sign-in error display; neither is a secret. This
  module owns only the session-token leak (SEC-3), so it leaves those to their owners (boundary clarity).

## Consequences

- **SEC-3 behaviour is unit-proven now** and mutation-discriminating: removing a token key from the set
  reds specific tests. The guarantee that no token **value** leaves the function is asserted directly
  (STRIP-009). See Verification for the exact mutation point and counts.
- **Consumer-ahead, by the established pattern.** Like the lifecycle-decision module (20270101), this
  foundation ships slightly ahead of its consumer: the bootstrap adapter that calls it lands with the
  session-flow cutover. Until then the module has no runtime caller; the legacy `AuthContext` strip stays
  the live behaviour on the old path.
- **The five @security scenarios (0469, 0470, 0508, 0743, 0830) stay `@pending`.** They flip executable
  when the bootstrap consumes this module end-to-end; de-pending a subset of the `session-lifecycle`
  flow now would break the traceability gate (20261207), exactly as it blocked PR #592. The unit tests
  are the executable proof of the pure logic in the meantime.
- **No live code path changes**, so nothing ships to members; the arch gate sees a pure addition.

## Verification

All 2027-01-02, on branch `feat/auth-rebuild-sec3-fragment-strip` vs `origin/main`:

- **Unit tests:** `vitest run strip-auth-fragment.test.ts` → 11 passed / 11. `[observed]`
- **Mutation proof (discrimination):** removing the `"access_token"` entry from the exported
  `AUTH_TOKEN_SECRET_KEYS` array (which also feeds the internal `STRIP_KEYS` set, so `access_token` is
  then neither flagged nor stripped) → **5 of 11 tests fail** (STRIP-001, 002, 006, 007, 009); restoring
  the key → **11 pass**. `[observed]` The five reds are the cases that assert `access_token` is flagged
  and removed and that its value does not leak; the other six either use a different key or assert the
  empty/anchor paths, so they stay green — which is why the count is 5, not 7.
- **Mechanical arch gate:** `npm run check:architecture` (`arch-gate --changed`) → PASS, 0 violations,
  on the two staged `.ts` files. `[observed]`
- **Type + format:** `tsc --noEmit` exit 0; `prettier --check` clean on all four files. `[observed]`
- **Traceability unchanged:** `check-auth-requirement-traceability` → OK, 244 scenarios / 9 tickets (145
  executable, 99 deferred) — this change flips no scenario, so the ledger is untouched. `[observed]`
- **Fresh-context judge-arch review:** general-purpose subagent over all 4 files × 4 questions + grep
  battery → source/tests/index matrix-clean; 2 LOW findings, both in this ADR (missing Alternatives /
  Verification, and the unverified count), both addressed here. `[observed: subagent report]`
- **Note on ADR header form:** the header uses `# <YYYYMMDD> —` (no literal "ADR" prefix) to match every
  recent sibling ADR (e.g. `20270101-auth-rebuild-data-proxy-endpoint.md`); `README.md` still states the
  older `# ADR <YYYYMMDD>` form, which the recent ADRs have already moved away from.
