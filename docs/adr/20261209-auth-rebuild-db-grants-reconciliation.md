# 20261209 — Auth rebuild Feature 1.1 Task 6: database grants reconciled against the repo (SPK-3)

- Status: Accepted
- Date: 2026-12-09
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — Feature **1.1 Identity engine and settings as code** (Build Order 2), **Task 6** / **TR-6** / **TAC-6**, closing audit finding **SPK-3** ("database grants and functions that are never checked against the repository migrations"). Scenario **AUTH-BDD-0442** ("The live database matches the reviewed access rules after each release"), the **in-release part**; its deferred part is alerting (**D-15** — alerts/on-call owned by the future observability service, D-65, out of scope here).
- Related: **0036-comprehensive-schema-reconciliation-gate** and **0035-db-objects-present-verification** (the live schema gate that reconciles object *presence* — tables, functions, views, policies, rls-enabled, … — but whose header explicitly defers *privilege state* to "a later phase … a manual-review bucket"; **this ADR is that later phase for the grant/privilege dimension**). **0056-projects-column-scoped-grant-enforcement** (column-scoped `REVOKE SELECT (col)` is enforced there by pgTAP; this gate defers that form to it). **20261208-auth-rebuild-feature-1.1-settings-as-code** (the Feature 1.1 record; Task 6 is its database half). **20261106-auth-rebuild-keep-users** (identity engine fixed as Supabase Auth; **TR-7** — this feature must not alter any user table, user id, or access rule; a *read-only reconciliation* honors that).

## Context

Audit finding **SPK-3** is that database **grants and functions are never checked against the repo
migrations**. Two outage/leak classes live in that gap:

- **Under-grant → 403 outage.** A migration GRANTs a privilege the running flow needs, but the
  migration is committed and never applied to prod (the PGRST202/42501 class — e.g. the 2026-06-25
  "all applications blank" outage was a missing `USAGE` on schema `private`; the `rpc-grants`
  regression locks in two `EXECUTE` grants that once 42501'd).
- **Over-grant → security hole.** The repo REVOKEs a privilege from `anon`/`PUBLIC` (the auth
  lockdowns: `record_event`, the rate-limit functions behind **D-19**, the admin RPCs), but prod
  still holds it. A column- or table-level `REVOKE` that is a **no-op** in Postgres (ADR-0056's
  `projects` leak — a column `REVOKE` against a role holding the table grant) is exactly this: the
  repo *says* locked, prod *is* open, and nothing noticed.

**ADR-0036** reconciles object **presence** against prod reality (the right shape — check the
territory, not the map — fail-closed, blocking). It deliberately reconciles *whether the function
exists*, not *who may execute it*; its header records privilege state as having "no structural
signature" and defers it to a manual-review bucket. So after ADR-0036, **AUTH-BDD-0442's "same
callable functions" is already live-reconciled, but "same table rules" — the grant/privilege
dimension — is not.** Feature 1.1 Task 6 (TR-6) is the decision to close it.

**TR-6 requires a live read** ("CI compares the **live** database grants and functions to the repo
migrations and fails on drift"). This is **not** in tension with D-69's "no live read / no credential
in CI": D-69 governs the **Supabase Auth settings** (dashboard config — Task 3/7), which have no
Management-API introspection and are guarded code-vs-repo. Task 6 is the **database** half, and the
database *is* introspectable (`has_*_privilege`, `pg_proc.proacl`/`relacl` via `aclexplode`) over the
same Management-API seam ADR-0036 already uses. The two guards sit in different lanes on purpose.

The honest difficulty ADR-0036 flagged is real: a *complete* ACL diff (every privilege in prod equals
the repo, including **default-privilege** and **ownership-implied** grants, `ALL FUNCTIONS IN SCHEMA`
fan-outs, dynamic `EXECUTE format('GRANT … %I …')` loops, column-scoped revokes) is **not soundly
statically derivable** from the migrations alone. An unsound differ would either false-red (block
every migration PR) or false-green (the worse failure for a security gate) — which would violate the
owner's standing directive to make the requirement *structurally* impossible to regress, not
nominally checked.

## Decision

Ship **`scripts/ci/check-db-grants-source.mjs`** (code `DB-GRANTS-SOURCE-001`, `ci-lane: bespoke`),
a **two-directional, sound** reconciliation of the **explicit** `GRANT`/`REVOKE` statements
in the migrations against prod ACL reality, for the API roles **`anon`, `authenticated`,
`service_role`, and `PUBLIC`**, over **relation (table/view/sequence), function, and schema** objects.
It reuses ADR-0036's machinery, not a second copy of it.

**Where the live half runs (and where it does not).** The live comparison runs in the **daily
`config-preflight.yml` sweep** (07:00 UTC + `workflow_dispatch`), the repo's existing home for
out-of-band prod drift ("private-schema grants dropped" is in its charter), which fails loud and pages
Discord via the Main failure-alert workflow. It is **deliberately NOT a per-PR required check.** A
per-PR gate must verify only what *that change* declares; a full live-equality grant comparison instead
reflects the whole **mutable** prod grant set — including drift unrelated to the PR — so wiring it into
the blocking per-PR gate would (a) block an inert feature PR on pre-existing, out-of-band prod drift it
does not own, and (b) make a per-PR merge depend on live prod state (against D-69's "no live read in the
per-PR path"). A daily sweep is also the better literal fit for 0442 ("matches the reviewed access rules
**after each release**"): post-release reconciliation, not a pre-merge check. The **per-PR** proof of
AUTH-BDD-0442 is the executable BDD step (extract-only repo-derivation) + `check-db-grants-source.smoke.test.ts`;
the **live** half is the daily sweep. This gate is read-only (TR-7), so running it daily never mutates prod.

1. **Derive explicit grant net-state (static).** Over the `codeView` of each migration (the shared
   `_sql-scan.mjs` tokenizer — comments, string literals, and dollar-quoted BDD/PL bodies are masked,
   so prose can never mint a phantom grant), parse `GRANT <privs> ON [FUNCTION|TABLE|SCHEMA|SEQUENCE]
   <obj> TO <roles>` and the matching `REVOKE … FROM <roles>`, in statement order across the corpus
   (last op wins). Each privilege × role × object is one identity:
   `role :: PRIV :: kind :: objid`. Function `objid` is the canonical identity
   (`public.name(argtypes)`) from the **shared `_sql-func-identity.mjs`** — the same normalizer
   ADR-0036 uses to match `pg_get_function_identity_arguments`, **extracted** from the schema gate so
   there is exactly one implementation.

2. **Two-directional reconciliation against prod (live, Management API).**
   - **must-be-PRESENT** = every (role, priv, obj) the repo **GRANTs** net of later REVOKEs →
     the gate asserts prod **has** it. A missing one is the under-grant/outage class.
   - **must-be-ABSENT** = every (role ∈ {`anon`, `PUBLIC`}, priv, obj) the repo **REVOKEs** net of
     later GRANTs → the gate asserts prod does **not** have it. A present one is the over-grant/leak
     class (the no-op-REVOKE and unapplied-lockdown bugs). `authenticated`/`service_role` revokes are
     reconciled must-be-absent only where the repo revokes them.
   Prod truth comes from `has_schema_privilege` / `has_table_privilege` / `has_function_privilege`
   (role, object, privilege) — the exact primitives `scripts/db-grant-audit.sql` already uses — one
   Management-API request per category, paged, retried on transient 429/5xx, **fail-closed** on no
   token / unreachable / bad response (a guard that cannot verify must not pass).

3. **Fail closed, never silently skip, on the non-derivable forms.** A statement the static derive
   cannot soundly expand is a **tripwire** that must be resolved in a reviewed sidecar
   (`scripts/ci/db-grant-dynamic.json`) or the gate fails closed — same discipline as ADR-0036's
   `db-dynamic-objects.json`. The tripwired forms are: dynamic `EXECUTE format('…GRANT/REVOKE…%I…')`
   fan-outs (17 files today); `GRANT … ON ALL FUNCTIONS|TABLES IN SCHEMA`; `ALTER DEFAULT PRIVILEGES`.
   **Column-scoped** `REVOKE SELECT (col) ON …` is **out of scope here and deferred to ADR-0056**
   (enforced by `supabase/tests/projects_sensitive_column_grant_test.sql`); a *new* column-scoped
   form not covered there trips the sidecar.

4. **Non-vacuous by construction.** Ship `check-db-grants-source.smoke.test.ts` with planted
   violations the gate MUST catch (a repo GRANT absent from a prod fixture → red; an `anon` privilege
   the repo REVOKEd but present in the prod fixture → red; a clean fixture → green; a missing token in
   CI → fail-closed). A zero-derived tripwire fails closed (derivation regressed or all tripwired). It
   carries its own smoke test (`check-guard-has-test`). As a `bespoke` lane it is **not** auto-run by the
   guard matrix (which runs only critical/standard lanes), so its live invocation is wired **explicitly**
   as a step in `config-preflight.yml` (the daily drift sweep), not in the per-PR `ci.yml` gate.

5. **Read-only (TR-7).** The gate only *reads* prod ACLs and *reads* the migrations. It never writes
   the database, never alters a user table, id, or access rule. It reconciles; it does not apply.

6. **Alerting is out of scope (D-15).** On drift the gate **fails the daily config-preflight run**,
   which the existing Main failure-alert workflow already surfaces to Discord — the post-release signal
   0442 asks for, reusing the sweep's own notification path, not a new alerting system. A richer
   per-flow alerting/on-call layer is still owned by the future observability service (D-65); no new
   alert work is in scope here.

7. **Pre-existing prod drift is a finding, not this gate's bug.** On first activation the live sweep is
   expected to red on **drift that predates this feature** (committed lockdowns/grants never applied to
   prod — the SPK-3 condition this gate exists to expose). That drift is a **separate, owner-triaged
   security remediation**, not something ticket 1.1 fixes or silences: the gate's job is to surface it.
   Whether to remediate the live grants or to record a **shrink-only** baseline of known drift (the
   `arch-gate.waivers.json` pattern) so the sweep reds only on *new* regressions is an owner decision,
   tracked separately from this ADR.

## Considered options

- **A — Sound two-directional explicit GRANT/REVOKE reconciliation (chosen).** Closes both SPK-3
  classes for the explicit-grant surface, which is where every auth lockdown and every outage-class
  grant actually lives. Non-derivable forms fail closed into a reviewed sidecar, so nothing is
  silently unverified. Honest boundary, structurally regression-proof for the covered surface.
  *Cost:* a sidecar to maintain for the 17 fan-out files; column-scoped grants covered by a sibling
  gate, not this one.
- **B — Fixed auth-critical invariant list only** (assert just `anon`-has-no-`EXECUTE` on the
  rate-limit/`record_event` fns, `private` USAGE present, …). Smaller and sound, but it is a hand-kept
  list, not a *reconciliation* — grant drift outside the list is invisible, so it does not satisfy
  TR-6's "grants match the repo." Rejected as under-building a decided requirement.
- **C — Full ACL diff (prod ACL == repo exactly, incl. default/ownership-implied).** The literal
  maximum, but not soundly derivable from migrations (ADR-0036's documented reason). High false-red
  risk (blocks every PR) and false-green risk (a security gate that lies). Rejected as conflicting
  with "structurally impossible to regress."

## Consequences

- **Good.** SPK-3's grant dimension is closed by a real, blocking, fail-closed CI gate, in both the
  under-grant and over-grant directions. AUTH-BDD-0442's in-release part ("same callable functions
  and table rules as the repo") is now live-reconciled: functions/policies/rls by ADR-0036,
  privileges by this gate. The func-identity normalizer has one home. No new credential class — it
  reuses `SUPABASE_ACCESS_TOKEN`, already a repo secret for ADR-0036.
- **Costs / limits (stated, not hidden).** (1) The **live half runs only in the daily config-preflight
  sweep** (needs the Management-API token); it is not a per-PR check, so a brand-new grant drift
  introduced by a merge is caught at the next daily run (≤24 h), not at merge time. Locally and on PRs
  only extract-only + fixture discrimination run, so "prod matches" reaches `observed` in the daily
  sweep, not from a developer's machine or a feature PR. (2) **Default-privilege and
  ownership-implied** ACLs are not reconciled — tripwired, not asserted; a privilege that exists in
  prod purely by Postgres default and is neither granted nor revoked in the repo is out of scope by
  design (the explicit-statement surface is what the migrations own). (3) **Column-scoped** grants are
  ADR-0056's, not this gate's. (4) The sidecar is maintenance the fan-out authors must keep current;
  the zero-derived and unregistered-tripwire fail-closed paths make a *forgotten* entry loud, not
  silent.

## Confirmation

- `node scripts/ci/check-db-grants-source.mjs` exits 0 only when every repo-declared explicit grant
  is present in prod and every repo-declared `anon`/`PUBLIC` lockdown is absent; exits non-zero
  (fail-closed) on drift, an unregistered tripwire, zero-derived, or no token. (`DB-GRANTS-SOURCE-001`.)
- `src/test/smoke/check-db-grants-source.smoke.test.ts` — planted under-grant and over-grant
  violations each turn the gate red; a clean fixture passes; a CI-seam/no-token run fails closed
  (the discrimination proof, per `verifiable-quality-gates`).
- `check-db-grants-source.mjs` is a `bespoke` lane, so the guard matrix (ADR-0047) does NOT auto-run it;
  its live invocation is wired explicitly as a step in `config-preflight.yml` (the daily sweep).
  `check-guard-has-test` and `check-ci-guard-integrity` stay green. **AUTH-BDD-0442** (in-release part)
  is proven per-PR by the executable BDD step (extract-only) + the smoke test; its live half runs in the
  daily sweep.
