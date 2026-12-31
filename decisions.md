# Architecture decisions — TechFleet Network

Standing rules for how this codebase is structured. `judge-arch` reviews every change against this
file; `arch-gate.config.json` (run by `scripts/ci/arch-gate.mjs`, wired as `check:architecture`)
enforces the checkable subset. Grow it one caught mistake at a time with `arch-encode`; keep it
lean — it loads every session.

**The intended shape:** `UI (src/pages, src/components) → data hooks (src/hooks, React Query) →
services (src/services/*.service.ts) → lib / integrations (src/lib, src/integrations)`. Data flows
down through owners; the UI never reaches past hooks/services to Supabase.

---

## The standing lens — four questions for every change

1. Boundary placement — is business logic out of components and route handlers?
2. Data ownership — does each fact have one writer?
3. Dependency direction — is domain code free of React/DOM/web concerns?
4. Error handling — does every failure recover, retry, or **report** (to operators, not just the user)?

## 1 · UI never touches Supabase directly

```
❌ never — inside src/components/** or src/pages/**
const { data } = await supabase.from('projects').select()
✅ always — go through the hook that owns this data
const projects = useProjects()      // useProjects → projectService
```

Writes to `profiles` go through **`ProfileService`** (it centralizes `deepSanitize` + the
mass-assignment allow-list). A raw `supabase.from('profiles').update(...)` in the UI is a security
regression (A03/A04), not just a layering smell.

## 2 · One fact, one owner

The **Gumroad membership** model is the template: the webhook writes only the `gumroad_sales`
ledger and one trigger (`compute_membership()`) derives every `membership_*` field — one writer,
one truth. Apply the same everywhere:

```
❌ never — a mirror kept in sync by hand, or two writers for one field
profiles.freescout_customer_id  // written by 3 functions on 2 different keys
✅ always — one idempotent writer keyed on an immutable id; display copies are labeled caches
```

Mirrors of Discord / Freescout / Airtable / Gumroad get a single sync path; `discord_user_id`
(immutable) is the identity key, not `discord_username` (a display cache).

This applies to **in-progress form state**, not only DB facts. A server-draft-backed create form
(`useServerDraft`) makes `draft.value` the one owner of what the user is typing — inputs read from
and write to it directly. Never keep a **second** field-state store (react-hook-form, a mirrored
`useState`) and sync it to the draft with effects: the two copies race, and on restore the form
renders **blank under the "your draft was restored" banner** (the class-draft outage, ADR-0051).

```
❌ never — a second store mirrored into the draft; they race, the restore is lost
const form = useForm(...)
useEffect(() => { draft.setValue(form.watch()); }, [form.watch(), draft]);        // mirror out
useEffect(() => { if (draft.restored) form.reset(draft.value); }, [draft.restored]); // hydrate in
✅ always — the draft buffer IS the form state (edit mode: one local state seeded from the row)
const form = isEdit ? editState : draft.value;
const setForm = isEdit ? setEditState : draft.setValue;
<Input value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} />
```

Canonical shape: `src/pages/ProjectFormPage.tsx` / `ProjectBlastComposer.tsx`. `judge-arch` owns
this one (no clean mechanical check — a file calling `useServerDraft` must not also mirror a
`useForm`/`useState` into it); the `keepInSync` built-in catches the tell-tale marker.

**Displayed stats are live-derived, never read from a stored counter.** A number shown to a human
is a live count of its owning rows, computed in the read path — not a denormalized total that a
cron/trigger refreshes. Stored counters freeze when their job stops and drift when a fact has two
writers (ADR-0050: Platform Signups sat at **768** for months because its snapshot's cron was not
running; course-card counts drifted via a `+1` trigger over an only-grows ledger).

```
❌ never — display reads a stored/aggregated counter that a job must refresh
value={stats.total_signups}                                  // network_stats_snapshots row — frozen when the cron dies
SELECT total_completions FROM course_completion_stats WHERE course_key = $1
✅ always — display is a live count of the owning rows, computed in the read
-- get_network_stats():             SELECT count(*) FROM profiles WHERE NOT is_test_account
-- get_course_completion_counts():  count members with a completed journey_progress row for every required task
```

Enforced: `arch-gate.config.json` forbids reading `course_completion_stats` /
`network_stats_snapshots` directly (`.from(...)`) under `src/**`; pgTAP
(`stats_live_derivation_test.sql`) + the `stats-live-derivation` smoke guard
prove the display RPCs read live. Static historical imports (pre-platform Airtable figures) are the
one exception — labeled caches in `network_stats_historical`, never presented as live.

## 3 · Domain code is web-free; one Supabase client

```
❌ never — a service importing React or touching the DOM
// src/services/*.service.ts
import { useMemo } from 'react'
window.localStorage.getItem(...)
✅ always — plain data in, plain data out; storage injected via src/lib/*
```

Exactly one client, at `src/integrations/supabase/client.ts`. Never a second `createClient`.
(The frozen auth area — `src/lib/auth/**`, `src/features/auth/**`, `main.tsx` boot, the client —
follows `06-auth-flow-lockdown`; do not touch without the auth regression suite.)

One owner for the session-timeout policy, at `src/lib/session-timeout-policy.ts`: idle-only
(activity resets the clock) with a long, _bounded_ backstop — never a second "clock" (ADR-0049).
`useIdleTimeout` exposes NO timeout override and `getSessionPolicyFailureReason` REQUIRES its
bounds, so a consumer cannot inject a divergent window — the owner is the only source.

```
❌ never — a rival "clock" constant, an owner constant copied out, or omitted policy bounds
const MAX_SESSION_AGE_MS = 4 * 60 * 60_000;         // a second clock that drifts from the first
const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;     // an owner constant copied outside the owner
getSessionPolicyFailureReason({ startedAt, lastActivityAt });   // omits the bounds — now a TS error
✅ always — import the single owner; pass the (required) policy bounds explicitly
import { SESSION_IDLE_TIMEOUT_MS, SESSION_ABSOLUTE_TIMEOUT_MS } from "@/lib/session-timeout-policy";
getSessionPolicyFailureReason({ startedAt, lastActivityAt,
  idleTimeoutMs: SESSION_IDLE_TIMEOUT_MS, absoluteTimeoutMs: SESSION_ABSOLUTE_TIMEOUT_MS });
```

`scripts/ci/check-session-timeout-single-owner.mjs` (required gate) fails on a legacy clock
constant (`IDLE_SESSION_AGE_MS`/`MAX_SESSION_AGE_MS`/`IDLE_TIMEOUT_MS`) declared anywhere, or an
owner constant declared outside the owner. It does NOT ban raw time literals by value (the tree
has many legitimate `* 60 * 1000` uses); a wholly new hand-rolled idle timer is a judge-arch/review
catch, not a mechanical one.

Session SURVIVAL is app-owned, never left to the SDK's background timer (ADR-0054). The 1-hour
access token is renewed by the app before it expires; the SDK's `autoRefreshToken` alone wedges on
the GoTrue Web Lock and silently signs an active tab out at expiry (the 2026-09 mid-work logout).

```
❌ never — trust `autoRefreshToken` alone to keep an open tab signed in
// client.ts sets autoRefreshToken: true and nothing else owns refresh → wedges on the Web Lock
✅ always — own the refresh: renew before expiry through the lock-retry wrapper, mounted app-wide
sessionPort.refreshIfExpiringSoon();   // <SessionKeepalive/> ticks it; withAuthLockRetry recovers the lock
```

Enforced by the keepalive tests: `SessionKeepalive.test.tsx` proves a mounted keepalive drives the
refresh when signed in, and `session-keepalive-mounted.smoke.test.ts` checks App.tsx wires
`<SessionKeepalive/>` into the shell.

## 4 · Every failure reports

```
❌ never — visible to the user, invisible to operators
try { await supabase.functions.invoke('promote-teacher') } catch { toast.error('failed') }
✅ always — route privileged calls through the audited wrapper
try { await auditedInvoke('promote-teacher') } catch (e) { report(e); toast.error('failed') }
```

`invokeEdge`/`auditedInvoke` report + retry; a bare `console.error` is not reporting (the logger
only writes to the browser console). Prefer flipping `no-raw-functions-invoke` to `error`.

The reporter is symmetric: an error the structural classifier _drops_ (`classify().report === false`)
is **still tracked** — in aggregate, never a silent `return` (ADR-0031).

```
❌ never — a classifier drop that vanishes: a persistently-broken backend seen as "transient"
           (every 500/timeout is) leaves ZERO durable signal, so the outage is invisible
if (!classify(err).report) return;
✅ always — record the drop into the per-minute aggregate; a spike surfaces in System Health
if (!classify(err).report) { recordClassifiedDrop(reason, source); return; }
```

Enforced by `scripts/ci/check-report-has-no-silent-drop.mjs` (AST: report()'s `!classified.report`
branch must call `recordClassifiedDrop` before it returns; fails closed if that branch is gone).
Per ADR-0021 this stays **aggregate** (one `client_error_suppressed` row per reason/source per
minute, tagged `classified:<reason>`), never a per-occurrence audit row.

And a supabase read must never **drop** its `error` — take `{ data, error }`, not `{ data }` (ADR-0032):

```
❌ never — a failed query is invisible: data is null and nothing knows why (blank data / infinite skeleton)
const { data } = await supabase.from('projects').select()
✅ always — take error and handle it (throw / report / branch)
const { data, error } = await supabase.from('projects').select()
if (error) throw error
```

Enforced by the `no-dropped-supabase-error` ESLint rule (`error`) + a shrink-only per-file budget
(`scripts/lint/dropped-supabase-error-grandfather.json`) + `scripts/ci/check-dropped-supabase-error-budget-shrinks.mjs`,
across `src/services`/`src/hooks`/edge (UI reads move into hooks in Phase 3). A new **directly-awaited**
supabase read that drops `error` fails ESLint; raising the budget errors in the shrink guard — both
blocked. The grandfathered sites burn to zero. (Conservative gaps, by design, not caught: a drop behind
a retry wrapper — `await withAuthLockRetry(() => supabase…)` — a non-standard client name, an
intermediate variable, or `(await …).data`. Fail-safe — they burn down with review, they never false-pass.)

And the `suppressForward` logger opt-out may be used **only** where the error is also reported (ADR-0033):

```
❌ never — silences the reporter bridge with nothing else reporting → silent drop once ramped
log.error("save", msg, {}, err, { suppressForward: true });   // and no report/reportError in this fn
✅ always — suppressForward pairs with a real report of the same error
log.error("save", msg, {}, err, { suppressForward: true });
reportError(err, "svc.save");   // (or handleServiceError, which reports itself)
```

Enforced by `scripts/ci/check-suppressforward-has-report.mjs` (AST: every `suppressForward: true`
must have a `report`/`reportError`/`reportValidationRejection`/`handleServiceError` in its enclosing
function; fails closed).

## 5 · Edge functions compose `_shared`

```
❌ never — hand-rolled per function (auth, client, CORS all drift)
const supabase = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
const cors = { 'Access-Control-Allow-Origin': '*' }
✅ always — import the shared helpers
import { getAdminClient }        from '../_shared/admin-client.ts'
import { requireAdminRequest }   from '../_shared/request-auth.ts'   // has_role RPC, one admin predicate
import { handleCors, jsonResponse } from '../_shared/http.ts'        // includes the x-trace-id preflight headers
```

A hand-rolled `Access-Control-Allow-Headers` list is the recruiting-center outage class: `invokeEdge`
attaches `x-trace-id` to every browser call, so a function whose inline allow-list omits it fails
preflight (`FunctionsFetchError`, zero edge logs) the moment its client migrates. **`check-no-inline-cors.mjs`
(gate-verify, ADR-0043) forbids it mechanically** — any function setting `Access-Control-Allow-Headers`
must import CORS from `../_shared/http.ts`; a shrink-only grandfather (`no-inline-cors-grandfather.json`)
tracks the pre-existing backlog to zero. Extending the shared set is fine (import it, then spread):

```
❌ never — a hand-rolled allow-list drifts from the shared set and omits x-trace-id
const cors = { 'Access-Control-Allow-Headers': 'authorization, content-type' }
✅ always — extend the shared owner when a bespoke header is genuinely needed
import { corsHeaders } from '../_shared/http.ts'
const cors = { ...corsHeaders, 'Access-Control-Allow-Headers': `${corsHeaders['Access-Control-Allow-Headers']}, x-internal-secret` }
```

The entrypoint composes the audit wrapper too — the ONE place an uncaught throw becomes an
`edge_function_error` audit row (§4) and an `x-trace-id` is guaranteed on the request/response:

```
❌ never — a bare handler: crashes vanish from audit_log, logs can't be traced
Deno.serve(async (req) => { ... })
✅ always — wrap the top-level handler (the label MUST equal the function's directory name)
import { withAuditWrapper } from '../_shared/audit.ts'
Deno.serve(withAuditWrapper('promote-to-teacher', async (req) => { ... }))
```

Enforced by `scripts/ci/check-edge-audit-wrapper-coverage.mjs` — a ratchet: every serving
`supabase/functions/*/index.ts` must wrap the entrypoint **directly** (the wrapper is the handler
passed to `Deno.serve`/`serve` — wrapping an inner sub-handler while serving a raw one is rejected,
not silently passed), the label must match the directory name, and the burn-down `ALLOWLIST` may
only shrink.

## 6 · Gate integrity — a check must fail closed, never pass falsely

The checks that guard this architecture must themselves never report a false green.

```
❌ never — a swallowed error or missing input becomes a silent pass
try { walk(ROOT) } catch { console.error(e); process.exit(0) }        // green forever if ROOT moves
✅ always — fail closed + prove what you inspected
try { files = walk(ROOT) } catch (e) { console.error(e); process.exit(2) }
if (files.length === 0) { console.error('scanned 0 files — path moved?'); process.exit(2) }
console.log(`OK — ${files.length} files scanned`)                     // evidence: what + how much
```

Every CI guard (`scripts/ci/*`) must (a) **emit a substantial evidence line** on success (what it
inspected + a count/paths), (b) **fail closed** — a missing input, internal error, or zero-scan
exits non-zero, never a silent `exit 0`, (c) never pass vacuously on a diff-based no-op.

And every guard must be **pinned by a committed test** — a guard proven only by an ephemeral
fixture (or never proven) can rot to a false green when its own logic regresses, and nothing
catches it.

```
❌ never — ship a guard whose only proof was a throwaway fixture you deleted
scripts/ci/check-foo.mjs        // no test references it; a broken regex ships green
✅ always — a committed test runs the guard against fixtures and asserts its exit codes
src/test/smoke/check-foo.smoke.test.ts   // clean → 0, violation → 1, missing input → 2
```

Enforced by `scripts/ci/check-guard-has-test.mjs` — a ratchet: every `scripts/ci/check-*.mjs`
(and `arch-gate.mjs`) must be referenced by a committed `*.test.ts`; guards predating the rule sit
on a burn-down `ALLOWLIST` that may **only shrink**.

And that test must **discriminate** — it must FAIL when the guard is a no-op. A test that execs
the guard but only asserts the happy path proves nothing; a _broken_ guard would still pass it.

```
❌ never — a vacuous guard test (passes even if the guard detects nothing)
it("runs", () => { runGuard(fixture); expect(true).toBe(true); })   // no assertion tied to detection
✅ always — assert a real violation is FLAGGED, so it reddens when detection breaks
it("flags X", () => expect(runGuard(violatingFixture)).toBe(1))     // fails if the guard stops detecting
```

Enforced by `scripts/ci/verify-guard-test-discrimination.mjs` — it no-ops every tested guard, runs
the smoke suite, and fails if any guard's test still passes. Prove it by hand: break a guard's regex
and its committed test must go red. See ADR-0022, ADR-0023; the transferable playbook is `AGENTS.md`.
`check-owasp-coverage` / `check-triage-actionable-parity` are the models. The meta-guard
`check-ci-guard-integrity.mjs` (wired into the required gate) enforces the worst case — no
`exit(0)` inside a `catch`; a deliberate fail-open opts out with a `// ci-guard-integrity-ok: <reason>`
marker. It also forbids a **hand-rolled directory walk** — a guard that reads the tree without the
shared `_guard.mjs` harness (which owns fail-closed / zero-scan / evidence). A genuinely bespoke reader
(a collision detector, a manifest generator, a DB/API query) opts out by **self-declaring in its own
file** — never by editing a central list, which made every guard PR conflict on one hunk (ADR-0046):

```
❌ never — a central Set every guard PR must edit (a conflict magnet), or a raw walk with no opt-out
const BESPOKE_DIR_READERS = new Set(["check-foo.mjs", …])   // two guard PRs always collide on this line
readdirSync(dir)   // a guard with no harness AND no marker → flagged as a hand-rolled walk
// see the ci-guard-integrity: bespoke-dir-reader marker docs   ← mid-sentence mention → does NOT exempt
✅ always — the marker is the LEADING content of a comment line, in the guard's OWN file, with a reason
// ci-guard-integrity: bespoke-dir-reader — reads migration filenames, not a recursive content scan
```

The marker must be the **leading content of a comment line and carry a `— <reason>`** (matched by an
anchored regex), so a mention embedded elsewhere — in a string literal, a help message, or mid-sentence
in prose (a "do NOT …" example, or a docblock documenting the format) — can't silently self-exempt; only
a deliberate, reviewed declaration does. That is the false-green this guard exists to catch. Broader fleet hardening (evidence counts + zero-scan asserts on the remaining
guards) is tracked in `docs/architecture/audit-2026-08/review-followups.md`. And a guard must actually **run**:
every `check-*.mjs` self-declares a **CI lane** (ADR-0047) and `check-guards-wired.mjs` fails if any guard
declares none. critical/standard guards ride the lint-arch matrices DERIVED from those markers
(`emit-guard-matrix.mjs`) so a new guard never edits `ci.yml`; a `bespoke` guard (special setup —
fetch-depth:0, prod creds, an own job) must have its own live workflow step (ADR-0024, mechanized in
**ADR-0029/0047**); deliberate deferrals go on a shrink-only allowlist.

```
❌ never — append your new guard to a hand-maintained matrix list in ci.yml (every guard PR collides here)
# .github/workflows/ci.yml
matrix: { check: [check-a.mjs, …, check-your-new-one.mjs] }   ← central list = per-merge conflict magnet
✅ always — the guard self-declares its lane; the matrix is DERIVED (emit-guard-matrix.mjs → fromJSON)
// ci-lane: standard   ← in the guard's OWN file (critical = blocking, standard = informational, bespoke = own step)
```

**Verify reality, not a ledger.** A gate must assert the thing that matters, not a claim that stands in
for it. The migration-applied gate (ADR-0020) queried prod's `schema_migrations` ledger — a table that
does **not** exist in our post-Lovable prod — so the query errored, the error read as "unreachable → skip
green," and the gate could never go red. It checked a claim (a missing one) instead of the schema itself,
and a migration (`feature_flags`) shipped unapplied undetected until it broke live traffic.

```
❌ never — verify a proxy/ledger that can be missing, stale, or forged (and skip-green when it's absent)
const applied = await q(`select version from supabase_migrations.schema_migrations`) // relation absent → warn → exit 0
✅ always — verify the reality the migration must produce, and fail closed when you can't check
const present = await q(`select tablename from pg_tables where schemaname='public'`)  // the object is there, or it isn't
if (!token) { console.error('cannot verify prod — no token'); process.exit(2) }        // can't check ⇒ red, never green
```

Enforced by `scripts/ci/check-db-schema-present.mjs` (**ADR-0036**, superseding ADR-0035/ADR-0020): every
schema object the committed migrations declare — 11 categories (table, extension, type, view, constraint,
rls_enabled, function, index, trigger, policy, column; cron deferred) — must EXIST in prod (queried over
HTTPS via the Management API) or the gate is red; no token / unreachable / unexpected response / a per-
category count that DROPS below its pinned FLOOR fails **closed** (ADR-0052: a drop-only floor, not an
exact band — benign growth never trips it, so unrelated migrations don't re-trip the gate). Blocking on
migration-touching PRs (`db-schema-gate`).

**No UTF-8 BOM in tracked text.** A BOM (bytes `EF BB BF`) at the start of a file is invisible in most
editors but makes `JSON.parse` throw — so a budget/allowlist file that silently gains one crashes the guard
that reads it (a self-inflicted false-red; on Windows an easy one — PowerShell's `Set-Content -Encoding
utf8` and `>` both prepend a BOM).

```
❌ never — write a repo JSON/text file in a way that can prepend a BOM
"…" | Set-Content -Encoding utf8 budget.json      # PowerShell adds EF BB BF → JSON.parse throws downstream
✅ always — write UTF-8 without a BOM (allowlist-reading guards also use the shared tolerant reader)
[System.IO.File]::WriteAllText($path, $text)       # no BOM; or an editor set to "UTF-8 (no BOM)"
import { readJson } from './_json.mjs'   // scripts/ci/_json.mjs: JSON.parse that strips a leading BOM
```

Enforced by `scripts/ci/check-no-bom.mjs` (blocking, in the gate job): any tracked text file beginning with
a BOM fails CI, so the class cannot enter the repo (**ADR-0035**).

**Test coverage is measured and floored — "tests pass" is not enough.** The suite had 465+ test files but
nothing measured or gated how much code they exercise (no coverage provider, no `--coverage` in CI), so
coverage could silently rot (enterprise-readiness audit 2026-10, H2). Coverage is now measured (vitest v8,
sharded → merged) and enforced against a **shrink-only** floor that may only rise.

```
❌ never — run the suite with no coverage measurement, or let the floor fall to pass
run: npx vitest run                                  # green says nothing about untested code
✅ always — measure, merge the shards, enforce the floor (fails CLOSED if coverage never ran)
run: npx vitest run --merge-reports --coverage
run: node scripts/ci/check-coverage-floor.mjs        # total.*.pct ≥ scripts/ci/coverage-floor.json
```

Enforced by `scripts/ci/check-coverage-floor.mjs` (blocking, `bespoke` lane — its own step in the `coverage`
merge job): it fails if any metric drops below `scripts/ci/coverage-floor.json`, and fails **closed** (exit 2)
if the coverage summary is missing/garbage (so "coverage never ran" is red, never a silent pass). Pinned +
discriminated by `src/test/smoke/check-coverage-floor.smoke.test.ts`. The floor is bootstrapped at 0 and
ratcheted up to the first measured value — it rises, never falls.

**Coverage proves lines ran; mutation proves the tests would CATCH a bug.** A test can execute a line
and assert nothing — coverage stays green while the test is worthless (the exact failure the guard
fleet's `verify-guard-test-discrimination` already prevents for *guards*, but nothing did for *product
code* — enterprise-readiness audit 2026-10). So the highest-risk product code is mutation-tested: Stryker
mutates it and the test suite must KILL the mutants, or the score falls below the break threshold and CI
is red.

```
❌ never — assume green tests are meaningful (a test can cover a line yet assert nothing)
it("sanitizes", () => { sanitizeHtml(input); /* no expect() */ });   // 100% coverage, catches nothing
✅ always — mutation-test the security-critical code; surviving mutants = tests that don't assert
npm run test:mutation   # stryker over stryker.conf.json's `mutate` target; break threshold fails CI
```

Enforced by `stryker.conf.json` + `.github/workflows/mutation.yml` (runs on `src/lib/**` / config changes,
weekly, and on demand; `coverageAnalysis: perTest` keeps it bounded). First target: `src/lib/security.ts`
(sanitization / redirect / crypto). `thresholds.break` is bootstrapped at 0 and ratcheted to the first
measured score; expand `mutate` to more of `src/lib` and `src/services` over time. Make it a required
check in branch protection to block merges on a score drop.

**The type-check gate checks every project, never a bare `tsc`.** The root `tsconfig.json` is a
references-only _solution_ file (`"files": []` + `references`). A bare `tsc --noEmit` does not follow
project references, so against that root it type-checks **zero files** and always exits 0 — a green
no-op that let a whole backlog of real type errors ship on `main` (the bug behind **ADR 20261009**). The
build (`vite build`) strips types with esbuild and never checks them, so the gate is the _only_ thing
standing between a type error and production.

```
❌ never — a project-less type-check against the solution tsconfig (checks nothing, green forever)
# .github/workflows/ci.yml
run: npx tsc --noEmit                 # files:[] + references ⇒ 0 files ⇒ always exit 0
❌ never — `tsc -b` in the gate: build mode is incremental; a warm run reports "up to date" and
#          skips re-reporting errors (observed flipping red↔green on an unchanged tree)
✅ always — one stateless `tsc --noEmit -p` per real project; fail closed on any error OR zero files
run: npm run typecheck                # scripts/ci/typecheck.mjs → app, node, test projects
```

Enforced by `src/test/smoke/typecheck-gate.smoke.test.ts` (in the required `gate-test` job): it fails
if CI reverts to a bare `tsc`, if the runner stops checking a project, or if any project's `include`
empties to zero files — and `scripts/ci/typecheck.mjs` itself exits non-zero on a zero-file project.
Test-only Node globals stay out of shipped UI via a separate `tsconfig.test.json`; the app project is
browser-pure.

**A quality gate never ends in `|| true`.** The Lighthouse workflow enforces the accessibility budget
(`accessibility=error:0.9`), but both its `lhci collect` and `lhci assert` ended in `|| true`, which
swallows every failure — the step exited 0 even when the a11y assertion failed, so the gate could never
go red (a false green; enterprise-readiness audit 2026-10, H1). A trailing `|| true` / `|| :` or a
`continue-on-error: true` on an assertion step defeats the gate the same way.

```
❌ never — swallow the gate's own failure so it can never block
run: lhci assert --assertions.categories:accessibility=error:0.9 || true   # a11y regression ships green
continue-on-error: true                                                    # same thing, step-level
✅ always — let the assertion fail the step (perf/seo stay `warn`, so prod variance can't flake it)
run: lhci assert --assertions.categories:accessibility=error:0.9
```

Enforced by `scripts/ci/check-lighthouse-gate-armed.mjs` (blocking, `critical` lane): it fails CI if the
Lighthouse workflow neuters its lhci commands with `|| true`/`|| :`/`continue-on-error: true`, and fails
closed (exit 2) if the workflow is missing or no longer references `lhci`. Pinned + discriminated by
`src/test/smoke/check-lighthouse-gate-armed.smoke.test.ts`.

**Every waiver expires — a permanent bypass is forbidden.** An `arch-gate.waivers.json` entry with an
empty/missing `expires` never expires, so the architectural backlog has no burn-down pressure (it sat at
305 waivers, 0 dated — enterprise-readiness audit 2026-10). A waiver is an *expiring* exception, not a
standing exemption. Because the gate runs `--changed`, an expired waiver only blocks a PR that TOUCHES
that file — so a dated backlog is a burn-down trigger, never an all-PRs cliff.

```
❌ never — a permanent waiver (no burn-down pressure)
{ "rule": "...", "path": "src/x.tsx", "approvedBy": "baseline", "expires": "" }
✅ always — a dated, expiring exception
{ "rule": "...", "path": "src/x.tsx", "approvedBy": "baseline", "expires": "2027-04-30" }
```

Enforced by `arch-gate.mjs` itself: it fails **closed** (exit 2) if any waiver has no valid, parseable
`expires` date, and `--baseline` emits a dated default (never `""`). Pinned + discriminated by AG-011/AG-012
in `src/test/smoke/arch-gate.smoke.test.ts` (undated / unparseable → exit 2). The backlog of 305 baseline
waivers is dated `2027-04-30`; shrink it (the file is the architectural backlog), and raise no new permanent ones.

**A `.feature` file is not coverage until a runner executes it.** Gherkin scenarios with no executable
runner are documentation that reads like tests — a false green of "we have BDD coverage" (re-audit
2026-10-30, BDD-1·BDD-2: ~106 scenarios, zero executed). A scenario proves behaviour only when a strict
runner binds it to real code and fails on an undefined/pending step; a scenario not yet wired must be
**visibly tracked as pending**, never silently skipped.

```
❌ never — a .feature nobody runs, or a pending scenario dropped silently (the runner just never sees it)
features/x.feature            # committed, cited as "coverage", but no cucumber job executes it
cucumber --tags 'not @wip'    # @wip scenarios vanish from the report — undefined steps never surface
✅ always — strict runner executes the implemented subset; pending is tracked in the datastore, not hidden
npm run test:bdd              # cucumber-js strict: an undefined/pending step is a HARD failure
# unimplemented features carry a @pending tag; the DERIVED datastore (features/bdd-index.json — generated in CI, NOT committed) records status: pending
```

Enforced by the blocking `bdd` CI job (strict `cucumber-js` executes the `not @pending` subset) plus
`scripts/ci/check-bdd-runner.mjs` (`bespoke` lane): it DERIVES the datastore fresh from the `.feature`
files (`features/bdd-index.json` is generated in CI, **not committed** — ADR 20261213, so there is no
committed copy to drift and no cross-PR conflict on it) and fails closed on a feature with no declared
audience, the **auth surface going dark** (an `@auth`/`auth-rebuild` feature exists but none executes —
inverted by ADR 20261206, auth now RUNS in this gate), an **empty** executable set (vacuous green), or
the committed human view `features/INDEX.md` drifting from the derivation. A second `bespoke` guard,
`scripts/ci/check-generated-bdd-index-uncommitted.mjs`, forbids re-committing the generated datastore.
Pinned + discriminated by `src/test/smoke/check-bdd-runner.smoke.test.ts` and
`src/test/smoke/check-generated-bdd-index-uncommitted.smoke.test.ts`. See **ADR 20261110**,
**ADR 20261206-auth-rebuild-test-cutover**, **ADR 20261213-generated-bdd-index-not-committed**.

---

## 7 · Schema changes are expand/contract

Migrations are forward-only, and one can be live on prod **while the old code still runs** (a `db push`
is not atomic with a deploy). So a migration must be safe to apply before the code that needs it ships,
and safe to leave applied if that code rolls back. Applying to prod is a **reviewer-gated, pre-merge**
pipeline step (`apply-migrations-prod.yml`, run on the PR branch behind the protected `production`
Environment), **not** a local `supabase db push` with the prod password — see ADR 20261126.

```sql
-- ❌ never — breaks still-running old code the instant it applies
ALTER TABLE profiles RENAME COLUMN full_name TO display_name;
ALTER TABLE orders  ADD COLUMN owner_id uuid NOT NULL;
-- ✅ always — EXPAND now (additive + backfill), CONTRACT in a later migration once no code uses the old shape
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS display_name text;   -- expand + backfill + dual-write in code
-- … later, separate migration: ALTER TABLE profiles DROP COLUMN IF EXISTS full_name;  -- contract
```

Rename/drop/type-change/`NOT NULL`/function-signature changes are all **contract** — never in-place, never
in the expand migration. Single-writer ownership moves (Phase 3) use expand→contract so readers never see a
half-applied state. Full rules + examples: `supabase/migrations/CLAUDE.md`. Rationale: **ADR-0026**

This was convention + reviewer only — nothing mechanical caught a slip, and a migration goes live on prod
(applied pre-merge via the reviewer-gated step, ADR 20261126) in parallel with the code deploy
(enterprise-readiness audit 2026-10, C3). Now enforced: a destructive,
in-place column change needs an explicit, reviewed contract marker, or CI is red.

```sql
-- ❌ never — an un-annotated in-place destructive change; breaks still-running old code the instant it applies
ALTER TABLE public.classes ALTER COLUMN outcomes SET NOT NULL;
-- ✅ always — split into expand (now) + contract (a later migration), OR, when it IS a reviewed contract,
--            declare WHY no running code uses the old shape so a reviewer signs off:
-- expand-contract-ok: dual-write shipped in #NNN; no reader references the old shape since v2
ALTER TABLE public.t DROP COLUMN old_c;
```

Enforced by `scripts/ci/check-migration-expand-contract.mjs` (blocking, `critical` lane). It matches a
**statement at a time** (so a multi-line change can't slip the line scanner) and flags the full
expand/contract rule set in `supabase/migrations/*.sql`: `DROP TABLE`, `TRUNCATE`, `DROP COLUMN`,
`RENAME COLUMN`/`RENAME TO`, `DROP FUNCTION`, `ADD … NOT NULL` without a `DEFAULT`, a bare `SET NOT NULL`,
`ALTER COLUMN … TYPE`, an `ADD CHECK`/`FOREIGN KEY` without `NOT VALID`, and a non-`CONCURRENTLY`
`CREATE INDEX` (an index or constraint on a table **created in the same migration** is auto-safe and not
flagged). Each flagged statement must carry its own `-- expand-contract-ok: <reason>` line (scope to one
rule with `-- expand-contract-ok=<rule>: <reason>`) or sit on the **shrink-only** grandfather
(`migration-expand-contract-grandfather.json`). Shrink-only is **mechanical**: the guard rejects any
allowlist entry dated on/after the widening cutoff (`20261110`), so a new violator can't be waved through by
adding its filename — a new migration must annotate. It also fails closed on a missing migrations dir / zero
migrations / unreadable allowlist, and prunes stale entries (a gone file, or one that no longer violates).
`COLUMN` is optional in Postgres, so the short forms (`DROP col`, `RENAME col TO`, `ALTER col TYPE`) are
caught too; the new-table exception is schema-aware and string-safe. Widened 2026-11-10 from the original
four column rules — **ADR 20261110** (re-audit REL-4/DB-3). Pinned + discriminated by
`src/test/smoke/check-migration-expand-contract.smoke.test.ts` (EC-001..EC-040).

---

## 8 · Untrusted content: one owner for stripping, redirecting, and error responses

Sanitizing HTML, validating a redirect, and shaping an error response are security invariants. Each has
**one owner**; hand-rolling a copy is how the same bypass ships six times (it did — see **ADR-0041**).

**HTML → text goes through the shared owner.** A single-pass tag regex is bypassable by nested
reconstruction and mishandles entities (CodeQL `js/incomplete-multi-character-sanitization`,
`js/bad-tag-filter`, `js/double-escaping`).

```ts
// ❌ never — a hand-rolled, single-pass stripper (defeated by <scr<script>ipt>; &amp;lt; → <)
const text = html
  .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
  .replace(/<[^>]*>/g, "")
  .replace(/&amp;/g, "&");
// ✅ always — the shared owner: fixpoint strip + tempered match + &amp;-last decode
import { htmlToPlainText, stripActiveContent } from "../_shared/html-to-text.ts";
const text = htmlToPlainText(html); // full strip to text (previews, email/Discord plain, embeddings)
const kept = stripActiveContent(markdown); // remove active vectors, keep benign markup
```

Enforced by `arch-gate` rule _"Edge functions must not hand-roll HTML stripping/sanitization"_ (forbids
`<[^>]` tag regexes outside `_shared`) + CodeQL (required). Client HTML that is _rendered_ still uses the
DOMPurify allow-list (`src/lib/security.ts#sanitizeHtml`).

**A user-controlled redirect target is validated before use** (CodeQL `js/client-side-unvalidated-url-redirection`,
`js/xss`). A host check uses the parsed hostname, never `.includes()`.

```ts
// ❌ never — an unvalidated ?redirect= reaches navigation (open redirect + javascript: XSS)
window.location.assign(searchParams.get("redirect") || "/dashboard");
if (value.includes("airtableusercontent.com")) {
  /* matches evil-airtableusercontent.com.attacker.test */
}
// ✅ always — reduce to a safe same-origin path; match hostnames by suffix
import { toSafeRedirectPath } from "@/lib/security";
window.location.assign(toSafeRedirectPath(searchParams.get("redirect")));
import { urlHostnameEndsWith } from "../_shared/url-host.ts";
if (urlHostnameEndsWith(value, "airtableusercontent.com")) {
  /* … */
}
```

**An edge error response never carries the error.** `error.message` / `error.stack` / `String(error)` in a
response body leaks internals (CodeQL `js/stack-trace-exposure`). Log the real error; return a static message.

```ts
// ❌ never — the caught error's text reaches the client
catch (e) { return jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 502); }
// ✅ always — log it, return a static message via the shared owner
catch (e) { log.error("provision failed", e); return errorResponse(e, "Support provisioning failed", 502); }
```

CodeQL was named as the enforcement, but there is no CodeQL config in the repo and ~21 functions shipped
the leak anyway (enterprise-readiness audit 2026-10). Now enforced mechanically by
`scripts/ci/check-no-error-in-edge-response.mjs` (blocking, `critical` lane): it flags a caught error's
`.message`/`.stack` (or `String(err)`) inside any `jsonResponse(...)` / `new Response(...)` body under
`supabase/functions/**`, while leaving the safe `errorResponse` owner and `console`/`log` calls alone;
fails closed on a missing functions dir / zero files. Pinned + discriminated by
`src/test/smoke/check-no-error-in-edge-response.smoke.test.ts`.

**Prompt-injection detection has one owner.** Deciding whether untrusted user text is a jailbreak /
instruction-override attempt (OWASP LLM01) is a security invariant — never a per-call hand-rolled copy.
This detector shipped TWICE (the live guard inline in `techfleet-chat` and a never-called
`hasPromptInjectionPattern` in `src/lib/security.ts` with DIFFERENT patterns and its own test), so the
copy that was tested was not the copy that ran — re-audit 2026-10-30 RH3·PAT-1, **ADR 20261106**.

```ts
// ❌ never — a second, per-file copy of the detector (drifts from the one that is tested/runs)
const PROMPT_INJECTION_PATTERNS = [/ignore\s+(previous|prior)\s+instructions/i, /jailbreak/i];
function hasPromptInjection(s: string) { return PROMPT_INJECTION_PATTERNS.some((p) => p.test(s)); }
// ✅ always — import the one owner (pure regex, usable from edge AND src)
import { hasPromptInjection } from "../_shared/prompt-injection.ts";
if (hasPromptInjection(lastUserMessage)) return boundaryReply();
```

Enforced by `scripts/ci/check-single-prompt-injection-owner.mjs` (blocking, `critical` lane): it flags a
NEW detector re-declared by name OR by the injection regex signature (a renamed copy) anywhere under
`src/**` / `supabase/functions/**` except the owner, and fails closed if the one owner is deleted or its
detector stripped. Pinned + discriminated by
`src/test/smoke/check-single-prompt-injection-owner.smoke.test.ts`; live behavior proved by
`supabase/functions/_shared/prompt-injection.test.ts`.

**A user id is not stored in the clear in web storage** (CodeQL `js/clear-text-storage-of-sensitive-data`).
When a marker only needs "same user vs different", store `fingerprintUserId(id)`, not the id.

**Dependency advisories are a blocking gate, not a report.** `npm audit` findings fail CI unless covered by an
unexpired entry in `security-advisories.waivers.json` (dated + reasoned + expiring — the only bypass, for
no-upstream-fix cases like quill). Enforced by `scripts/ci/check-dependency-advisories.mjs`. Rationale: **ADR-0041**
(builds on ADR-0036's schema-reconciliation gate that supersedes ADR-0035/ADR-0020, ADR-0024's prove-at-the-owning-layer/pgTAP).

---

## 8 · The raw edge-error shape has one owner

`invokeEdge` normalizes edge failures into a typed `EdgeInvokeError`. Only the error
normalization/classification layer may touch the raw supabase error shape; every other consumer uses
the normalized form.

```ts
// ❌ never (outside src/lib/errors, transient-*, error-reporter, invokeEdge)
const status = (error as { context?: { status?: number } }).context?.status;
if (err instanceof FunctionsHttpError) {
  /* … */
}
// ✅ always — route through invokeEdge and read the typed field
const data = await invokeEdge<T>("fn", { body }); // throws EdgeInvokeError
// in catch: const status = err instanceof EdgeInvokeError ? err.status : undefined;
```

Enforced by `scripts/ci/check-no-raw-functions-error-shape.mjs` (blocking) — defense-in-depth that
blocks the **common, direct** couplings (`.context.status`, `["context"]`, `instanceof`/`.name ===`
`Functions*Error`). It is a regex guard, so it is **not** complete: intermediate-variable / aliased /
destructured access slips past it. The **by-construction** guarantee comes from Phase 1's no-raw-invoke
ban — once `no-raw-functions-invoke` is `error` and every call goes through `invokeEdge`, consumers never
receive a raw error to couple to. Residual coupled consumers at un-migrated raw-invoke sites are tracked
for Phase 1. Rationale: **ADR-0028**.

**A slow edge function's client timeout belongs in the per-function registry, not at the call site.**
`invokeEdge` imposes an 8s `AbortController` default; the raw `supabase.functions.invoke` had **no**
client timeout. A bulk / cascade / sequential / live-upstream-fetch function invoked without a longer
budget silently caps at 8s — the client aborts with `TimeoutError` while the **server keeps running**, so
the user sees a false failure and the audit gets a spurious `edge_invoke_failed` on exactly the large
operation the code exists for. This recurred five times in the Phase-1 burn-down (`delete-account`,
`replay-dlq-emails`, `get-discord-member-count`, `gumroad-backfill`, `translate-bundle`) — a per-call
`timeoutMs` does not travel, so the _next_ caller of the same function re-inherits the 8s bug.

The budget is a property of the **function**, so it lives with the function's identity:

```ts
// ❌ never — a slow function trusts the 8s default, or its budget is pinned at the call site
await invokeEdge("some-slow-report", { body }); // unregistered → 8s aborts a long call
await invokeEdge("some-slow-report", { body, timeoutMs: 30_000 }); // right value, wrong place — the next caller forgets
// ✅ always — register the budget once; every call site (present + future) inherits it
// src/lib/edge/edge-timeouts.ts:  "some-slow-report": 30_000,
await invokeEdge("some-slow-report", { body }); // resolves to 30s via the registry
```

`invokeEdge` resolves `explicit timeoutMs → EDGE_FUNCTION_TIMEOUTS_MS[fn] → 8s`. Registering a slow
function makes the 8s-abort structurally impossible for it: you cannot forget a timeout you never type.
`edge-timeouts.test.ts` enforces the registry can't rot (every key is a real `supabase/functions/<name>/`,
every value exceeds 8s). The **judge-arch lens** remains the backstop for a _newly added_ slow function
not yet registered (duration isn't statically knowable). And on any such site, a catch that filters the
user-facing message must test `err instanceof AppError` (covers `TimeoutError`), **not** just
`EdgeInvokeError`, or the timeout leaks `"Edge function X timed out"`. Rationale: **ADR-0028**.

**Not every call-site `timeoutMs` is a registry candidate — three that deliberately stay put.** The
registry keys on a **function's identity** and carries **only** a timeout. A budget belongs at the call
site (not `edge-timeouts.ts`) when any of these hold — "migrating" one of these into the registry is a
mistake, not thoroughness (judge-arch has flagged all three; this note is the standing answer):

```ts
// ❌ never — registering these is wrong:

// 1. Not an invokeEdge call at all. withBoundedSave wraps a direct Supabase DB write (timeout → probe,
//    not → abort) and owns its own DEFAULT_TIMEOUT_MS. There is no supabase/functions/<name>/ dir, so
//    edge-timeouts.test.ts would fail on the key. (src/pages/ProjectFormPage.tsx)
await withBoundedSave({ timeoutMs: 15_000, save, probe });

// 2. Legacy-email invoke slated for deletion. send-announcement-email is in FORBIDDEN_FUNCTIONS and
//    trips no-legacy-email-send (warn); the email-rearchitecture track routes it through the v2
//    EnqueueEmail use-case, which removes the invoke entirely. Registering blesses a doomed call and
//    leaves dead config the test can't flag while the fn dir still exists. Single caller today; a 2nd
//    caller trips the lint warn, not the 8s bug — so the registry buys nothing. (src/services/announcement.service.ts)
await invokeEdge("send-announcement-email", { timeoutMs: 150_000, noRetry: true });

// 3. Slowness is per-call-variant AND the budget is coupled to noRetry. handoff-submit is fast for
//    text/link (correctly 8s) and slow only for a ≤50 MB file upload, which also needs noRetry:true
//    (a retried upload duplicates the stored blob + submission row). A per-function key over-applies
//    120s to the fast paths and carries neither the variant scoping nor noRetry. (src/services/handoff.service.ts submitFile)
await invokeEdge("handoff-submit", { body: form, timeoutMs: 120_000, noRetry: true });
```

Register in `edge-timeouts.ts` only when the **whole function** is uniformly slow and a bare
`invokeEdge("fn")` is the intended shape at every site. Rationale: **ADR-0028**.

---

## 9 · Fleety never denies a capability it has (truthful capability, one source)

Fleety's ONLY model of what it can do is the system-prompt prose in `techfleet-chat/prompt.ts` —
reading a shared board is a server-side pre-fetch (ADR-0010), never declared to the model as a
tool, so a false or missing capability line becomes a confabulated denial. Fleety read a member's
Figma board, then on a follow-up that re-shared no link it lost the board and told the member
"I can't access external links or peek into Figma files" — a capability it had just used (ADR-0034).

```
❌ never — a blanket "no I/O" claim in the prompt, or material harvested from the latest message only
"You generate conversational text only — no tools, files, or API calls."   // false — it DOES read Figma
const materialUrls = extractAllowedUrls(lastUserMessage, 2);                // board evaporates next turn
✅ always — an unconditional truthful capability line, and material carried across the thread
"You CAN read the text of a viewable Figma/doc link… NEVER tell a member you cannot open links…"
const materialUrls = extractRecentAllowedUrls(sanitizedMessages, 2);        // re-reads a board shared earlier
```

Enforced by `techfleet-chat/prompt.test.ts` (the base prompt must NOT contain the "conversational
text only / no tools" claim and MUST carry the "WHAT YOU CAN READ" + anti-denial block; the pure,
first-person `detectsCapabilityDenial` flags the incident strings, passes the honest scoped "that
one link wasn't viewable" reply, and passes a review that merely quotes the member) +
`_shared/material-fetch.test.ts` (a board shared earlier is still returned on a follow-up with no
link). On a turn that HAD readable material the handler generates the answer non-streamed and
replaces a detected first-person capability-denial with an honest fallback **before any of it
reaches the member** (a denial can't even flicker on screen); an empty/error gateway response is
reported separately, never as a capability-denial. Rationale: **ADR-0034**.

---

## 10 · Edge calls carry a validated request/response contract

A client→edge call whose shape is agreed only by convention drifts silently: one side renames or drops
a field and the mismatch surfaces far away as an undefined read or a wrong value, never at the call.
Every `invokeEdge` call site must carry a Zod contract — `bodySchema` (checked before send) and/or
`responseSchema` (checked after receive) — so a drift throws a reported `EdgeInvokeError` instead of
flowing through as `unknown`-cast data. The helper (`src/lib/edge/invokeEdge.ts`) is the single owner
of that validation; call sites pass schemas, never re-implement the check.

```
❌ never — a bare body + an unchecked, unknown-cast response (a shape drift fails silently)
return invokeEdge<DownloadLink>("handoff-download", { body: { output_file_id: id } });

✅ always — a schema on each end; the result TYPE is inferred from the response schema (one source)
const downloadLinkSchema = z.object({ url: z.string(), format: z.string(), expires_in: z.number() }).passthrough();
export type DownloadLink = z.infer<typeof downloadLinkSchema>;
return invokeEdge("handoff-download", {
  body: { output_file_id: id },
  bodySchema: z.object({ output_file_id: z.string() }).strict(),
  responseSchema: downloadLinkSchema,
});
```

Response schemas use `.passthrough()` and assert only the fields the client reads (a server adding a
field must not red a valid response); a multipart (`FormData`) body carries a response schema but no
body schema. Adoption is a shrinking backlog, not a big-bang: `check-invokeedge-schema-adoption.mjs`
(`ci-lane: critical`) pins the per-file count of schema-less callers in
`invokeedge-schema-adoption.snapshot.json` and fails CI when the count rises (a new schema-less caller)
**or** falls without the snapshot being tightened (a stale number); `--update` itself refuses to raise
the total (so a new caller can't be snapshotted green — it must carry a schema). `src/features/auth/**` callers are
excluded (owned by the auth refactor, via `sessionPort`). Enforced by that guard + its discrimination
smoke test and `src/test/lib/invokeEdge.test.ts`. Rationale: **ADR 20261110**, ARCH-2 / ARCH-4.

---

## Decision log (ADRs)

Bigger or reversible decisions (which email pipeline is canonical, who owns `freescout_customer_id`,
Discord role-state ownership, the network-stats RPC) go in `docs/adr/` — use the
`architectural-decision-records` skill. This file holds the standing rules; the ADRs hold the dated why.

_The `judge-arch` / `arch-encode` skills live in `.claude/skills/`, sourced from
[techfleetworks/enterprise-software-AI-skills](https://github.com/techfleetworks/enterprise-software-AI-skills)._
