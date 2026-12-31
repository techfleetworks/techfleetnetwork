# 20261208 — Auth rebuild Feature 1.1: settings-as-code under D-69 (re-anchor of the registry)

- Status: Accepted
- Date: 2026-12-08
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — Feature **1.1 Identity engine and settings as code** (Build Order 2). Governing decisions **D-69 (merged with D-47)** settings hard-coded in the repo, CI checks code against them, no live read and no credential in CI, no apply-on-deploy; **D-3** auth email send limit raised above 2/hour; **D-4** secrets stay in Supabase Vault. Audit root cause P1; findings HB-3, L-6, DASH-4, SEC-8, SPK-3.
- Supersedes: **20261206-auth-rebuild-settings-registry** *as the Feature 1.1 decision record*. The registry pattern it decided (D-71 one zod contract, D-72 session values, the single-source drift gate, inert strangler) is **retained unchanged** and extended here; only the Feature-1.1 framing (anchored to D-71/D-72, scoped to the session-timeout slice) is corrected.
- Related: 20261106-auth-rebuild-keep-users (identity engine fixed as Supabase Auth; this feature stores and guards its settings, never alters a user table, user id, or access rule — TR-7); 0036-comprehensive-schema-reconciliation-gate and 0035-db-objects-present-verification (the live schema gate SPK-3 extends); 0049-session-idle-timeout-single-owner (live timeout owner, unchanged here); 20261208-auth-requirements-fidelity-gate (the traceability gate that now holds this ticket's owner scenarios); 20261207-auth-requirement-traceability.

## Context

PR 01 built a zod settings registry and shipped it as "Feature 1.1," anchored to **D-71/D-72**.
That was requirement drift: Feature 1.1's governing decision is **D-69 (merged with D-47)**, and the
ticket owns **12 live `AUTH-BDD-####` scenarios** (6 more superseded by D-69) that PR 01 never made
executable — it shipped 3 genuine foundation scenarios and none of the 12 owner scenarios
(`grep -c AUTH-BDD src/features/auth-rebuild/auth-settings-registry.feature` → 0, observed). The
registry itself is correct and useful; what was missing is Feature 1.1 proper.

The audit's biggest root cause is settings drift (problem P1): password rules, the email and code
limits, the confirmation code length, and the redirect allow-list live only in the Supabase
dashboard, where they drift and nothing checks them. The canonical break is HB-3/L-6 — the
confirmation code set to 8 digits in the dashboard while the confirm box accepts only 6, so a
correct code can never be typed. DASH-4/SEC-8 are a dashboard-only 2/hour auth-email limit and weak
password settings; SPK-3 is database grants and functions never checked against the repo migrations.

**D-69 (merged with D-47), reconciled 2026-11-09**, decides how the settings are guarded: the
setting values are **hard-coded in the repo as the one source of truth**, and CI **fails the build
when code disagrees with them**. Nothing reads the live Supabase project and no credential sits in
CI; the accepted assumption is that only the owner changes Supabase settings, updating the repo
value in the same push. D-69 **dropped the live-read drift check and the apply-on-deploy mechanism**.
This reconciliation rewrote Task 3 to the code-versus-repo check, superseded Tasks 5 and 7, superseded
scenarios AUTH-BDD-0623/0932/0938/0939/0940/0941, and rewrote AUTH-BDD-0933 to the code-versus-repo form.

The ticket's Technical-Acceptance table reconciles every live owner scenario to a D-69-compatible
requirement. The Use Cases page Gherkin for the still-live scenarios (0931, 0591, 0621, 0934) was
left in the pre-D-69 live-read/apply wording ("kept until trace reconciliation"); the owner directed
(2026-12-08) that those four be authored in the D-69 code-versus-repo form and the Use Cases page
synced to match, completing that trace reconciliation.

## Decision

Feature 1.1 is **settings-as-code under D-69**, built by **extending** the retained D-71/D-72
registry — not rebuilding it. Six parts:

1. **Re-anchor (record correction).** Feature 1.1's governing decisions are **D-69/D-47** (guard
   mechanism), **D-3** (email limit) and **D-4** (secrets in Vault). D-71/D-72 are retained as the
   registry's internal contract decisions, not as Feature 1.1's anchor. The ticket owns 12 live
   scenarios; this ADR's Confirmation names the gate that holds them.

2. **Extend the one registry (TR-1, TR-9).** Add to `domain/settings/auth-settings.schema.ts` +
   `auth-settings.registry.ts` every Supabase Auth setting the design depends on, each hard-coded as
   the documented source of truth: confirmation **code length** (8, D-47/D-37, fixes HB-3), code
   lifetime, **password rules**, **email and code rate limits** (the auth-email send limit pinned
   **above 2/hour per D-3**), the **redirect allow-list** and **main address**, and the
   **refresh-token reuse window** (`refresh_reuse_interval_seconds`, pinned here; the reuse *behavior*
   ships with Feature 3.3). The dashboard is still set by hand to match; the repo value is what code
   is checked against.

3. **An allowed range/shape and no secrets for each setting (TR-2, TR-8).** Every stored setting has
   a zod range/type (the parse-at-load already reds out-of-range and unknown keys). CI fails on a
   value out of range, an unknown setting, a **missing** setting, or a **secret value** in the file
   (only secret *names* may be stored; values stay in Supabase Vault, D-4).

4. **A code-versus-repo settings check in CI (TR-4, D-69).** CI fails the build when code that
   depends on a setting disagrees with the hard-coded registry value — with **no live read** and **no
   credential**. The canonical case is a code box whose slot count disagrees with the registry
   `code_length`. This is Task 3 and scenario AUTH-BDD-0933.

5. **One owner for the confirmation code length (TR-3).** The code box, the confirmation email, and
   the identity-engine setting all read **one** registry value, so an 8-vs-6 mismatch (HB-3/L-6)
   cannot recur. The code-versus-repo check (part 4) is what enforces it.

6. **Database grants and functions checked against the repo (TR-6, SPK-3, Task 6).** CI compares the
   live database **grants and functions** to the repo and fails on drift, filling the gap the
   schema-presence gate (ADR-0036) leaves explicitly unverified. This uses the schema-reconciliation
   gate's existing live read (ADR-0035/0036), which is **outside D-69's no-live-read scope** — D-69
   governs the *settings registry*, not the schema-reconciliation gate.

**No apply-on-deploy (TR-5, D-69).** Settings are set by hand in Supabase; the repo holds the
source-of-truth values and CI guards that code matches them. Tasks 5 and 7 and scenarios 0940/0941
are superseded.

**No change to users, ids, or access rules (TR-7).** This feature stores and guards settings only.

**Pattern-decision record (pattern-selector).** Problem/forces: one source of truth for every auth
setting (settings drift, P1) `[observed: audit P1; HB-3/L-6 8-vs-6 break]`; a machine check must fail
the build when code disagrees with that source, with no live credential in CI (D-69)
`[documented: D-69/D-47]`; the code length must have exactly one home consumed by box + email +
engine (TR-3) `[observed: code length hardcoded 6 in ~7 files, rebuild specs say 8 — survey]`.
Lifetime forces: every auth flow and the whole rebuild consume this registry; 767 → 10× users;
audit/compliance want setting changes in version control. Cost of deferring: leaving settings in the
dashboard is exactly the drift that caused P1 and HB-3. Candidates considered: (a) bare exported
consts — no validation, the status quo that drifted, rejected; (b) a class/DI container — no second
implementation, no runtime swap, YAGNI, rejected; (c) **a zod-validated Registry (Fowler, PoEAA) + a
CI drift gate** — chosen, and already in place from 20261206, so this feature extends it. Decision:
extend the Registry; add the code-versus-repo gate and the SPK-3 grants gate. Failure/rot prevented:
a setting drifting between dashboard and code; an 8-vs-6 code-length mismatch; a secret committed to
the file; a silent grant/function drift. Security trade-off: settings-as-code removes dashboard-only
values; secret *values* never enter the repo (D-4); the refresh-reuse window bounds token reuse
(OWASP session). Honest limit: with no live read (D-69) an out-of-band dashboard change is **not**
auto-detected — accepted because only the owner changes Supabase settings in the same push.
Operational cost: one extra load-time parse; three CI checks to maintain (the existing single-source
guard, the new code-versus-repo check, the new grants gate). Verify correct application: each gate
ships a discrimination test that reds when the gate is neutralized (verifiable-quality-gates); the
12 owner scenarios execute in the `bdd` job and are held by the requirement-fidelity gate
(20261208). Real guarantee: the zod parse (throws on a bad value) + the `z.infer` types + the three
CI gates + the executable owner scenarios.

## Setting values: decided vs owner-pending (skeptical audit of this ADR, 2026-12-08)

A skeptical re-read of the decisions found that only two setting families are pinned to a value; the
rest name the setting but not its number, so they cannot be hard-coded without inventing a
security-sensitive value — which is the exact drift this redo exists to prevent. Recorded here so the
registry is filled only from decided sources.

**Decided — pinned now (evidence: Auth Refactor Decision Tracking):**
- `code.length` = **8** (D-37, owner 2026-11-08, "the OTP is 8 digits… make the confirmation input
  8 slots… pin the length in config as code so CI catches drift"; fixes HB-3). Allowed range 6–10
  (from AUTH-BDD-0935's failing examples 5 and 11).
- `password`: min length **12**, require upper + lower + digit + special, **leaked-password check on**
  (HaveIBeenPwned k-anonymity, owner 2026-11-08), **max 72 bytes** (owner 2026-11-07, "12 or more
  characters, leaked password check on, max 72 bytes").
- Session family — already pinned (D-72).
- Secret **names** only; values stay in Supabase Vault (D-4) — AUTH-BDD-0944.

**Pinned by the owner 2026-12-09 (after the skeptical audit surfaced the gap):**
- `code.lifetimeMinutes` = **60** (OTP expiry) — AUTH-BDD-0935/0937.
- `email.sendRateLimitPerHour` = **100** — D-3 "above 2/hour, sized to the Resend plan and ~10×
  members"; the owner pinned 100 — AUTH-BDD-0591.
- `session.refreshReuseIntervalSeconds` = **30** — pinned here; the reuse *behavior* ships with
  Feature 3.3 (AUTH-BDD-0504/0505).
- `mainAddress` = **https://www.techfleet.network** and `redirectAllowList` =
  **[www.techfleet.network/**, techfleet.network/**, techfleetnetwork.mdenner.workers.dev/**]** —
  the live Supabase URL configuration recorded as code (D-69; source
  `docs/runbooks/cowork-cutover-config.md`) — AUTH-BDD-0621.

**Deferred by the owner 2026-12-09:** the per-address / per-day email caps (3/rolling-hour, 6/day,
per-sender) belong to **Feature 1.11** ("Fair limits that see real people"), which owns both the
values and the limiting behavior — they are **not** in the 1.1 registry.

Every setting in scope is now a decided value; nothing is invented. Observed note on 0621: the live
redirect list also carries the apex (`techfleet.network`) and the preview worker, so the scenario's
"holds only {main_address} paths" is recorded as the pinned list as-is (tightening it is a separate
reviewed change, not this ticket — TR-7 stores and guards, it does not change access rules).

## Consequences

- **Good:** every auth setting the design depends on is one audited source of truth in the repo; a
  bad, unknown, missing, or secret value fails CI at load; an 8-vs-6 code-length mismatch cannot
  recur; grant/function drift is caught. Feature 1.1's 12 owner scenarios become executable and are
  held by the traceability gate, so the PR-01 drift cannot repeat silently.
- **Trade-off (honest limit, D-69):** there is **no live read of the Supabase Auth settings**, so a
  dashboard change made out-of-band (not in a push that also updates the repo) is not auto-detected.
  This is the accepted D-69 assumption (only the owner changes settings, in the same push). Scenarios
  0932/0938/0939 (live-read/drift) and 0940/0941 (apply/rollback) are superseded with it.
- **Deferred behavior:** 0504/0505 (refresh-token reuse ends the session) ship with Feature 3.3; here
  only the reuse-window *setting* is pinned. 0442's alerting is out of scope this release (D-15); the
  in-scope part is the grants/functions-vs-repo check.
- **Notion sync:** the Use Cases page Gherkin for 0931/0591/0621/0934 is rewritten to the D-69
  code-versus-repo form to match the ticket's TAC reconciliation (owner-directed 2026-12-08).
- **No prod regression:** the registry stays inert (strangler); `session-timeout-policy.ts` remains
  the live timeout owner. The new gates add CI checks only.

## Verification / Confirmation

- **Owner scenarios (executable):** `src/features/auth-rebuild/**` carries AUTH-BDD-0931, 0933, 0934,
  0935, 0936, 0937, 0944, 0591, 0621 as executable Gherkin run by the `bdd` job; 0442 (part) is the
  SPK-3 grants gate; 0504/0505 are committed `@pending` (behavior in 3.3, window pinned here). All 12
  ids are mapped in `features/auth-rebuild/requirement-map.json` and reconciled to
  `requirements-snapshot.json`, so the requirement-fidelity gate (20261208) holds them.
- **Code-versus-repo + registry validation gate:** fails on a code/registry disagreement, an
  out-of-range value, an unknown key, a missing setting, and a secret value; each failure mode has a
  discrimination test that reds when the rule is neutralized.
- **SPK-3 grants/functions gate:** fails on a live grant or function absent from (or extra to) the
  repo expectation; discrimination test included.
- **Single-source code length:** the code box, the email, and the registry resolve to one value; the
  code-versus-repo gate reds if any disagrees.
- `npm run check:architecture` exits 0; **judge-arch** PASS or waived; `tsc`, lint, and
  `check_adr.sh` clean (run before merge).

## Remaining (not this ticket)

- The refresh-token reuse *behavior* (0504/0505) — Feature 3.3.
- Live-grant **alerting** — out of scope this release (D-15).
- Adopting the D-72 session values into live behaviour behind a flag — its own later ADR (unchanged
  from 20261206's Remaining).
