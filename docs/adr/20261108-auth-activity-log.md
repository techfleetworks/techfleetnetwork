# 20261108 — Auth activity log: a dedicated `auth_activity_log` (operational) + the `audit_log` (tamper-evident), one write path

- Status: **Accepted** (owner accepted the dedicated-table option on 2026-12-07; drafted Proposed 2026-11-08)
- Date: 2026-11-08 (accepted 2026-12-07)
- Deciders: Morgan Denner (owner); drafted with architectural-decision-records, pattern-selector, compliance-data-lifecycle
- Repo file: `docs/adr/20261108-auth-activity-log.md`. The Notion page
  (app.notion.com/p/4131a3bddce581599461ce138fd22371) and this file say the same thing; when one
  changes, the other changes in the same edit.
- Related: completes the per-transition store the XState flow-machine ADR (20261108) names as a hard
  dependency. Implements **D-65** (every auth event carries a system-vs-person cause tag) — and
  **refines its wording** (see below) — and **D-7** (90-day retention). Builds on **ADR-0060**
  (`record_event` is the single write path for `ops_events`/`ops_metrics`/`audit_log`), **ADR-0026**
  (expand/contract), **ADR-0028** (edge error shape). Serves Feature 1.14 and Feature 1.3. Relates to
  **D-10/D-20** (tamper-evident record for deletions and admin actions). Carries the closed reason
  codes + cause tags from 20261207-auth-reason-code-closed-list (Feature 1.9).

## Context

Admins cannot see what happens when members try to get in. The account activity log refuses some
event kinds and drops them silently (L-5, BUG-19, NEW-BOOT-1); the legacy Supabase/GoTrue logs keep
~7 days and collapse every failure into one generic code (Q10); and no single request id follows one
attempt across the layers. So the confirmation rate was never measured and an unexplained spike went
unexamined (Vision Board P3, P9).

`public.record_event(p_sink, p_kind, p_actor, p_payload, p_severity, p_ref_table, p_ref_id)` is the
single documented write path for `ops_events`/`ops_metrics`/`audit_log` (ADR-0060), service-role only
`[observed: migration 20260602230329; GRANT EXECUTE … TO service_role; REVOKE … FROM PUBLIC]`. The
open question this ADR answers: do auth's per-step events share `ops_events`, or get their own table,
and where do the tamper-evident security events go.

### D-65 refinement (owner decision, 2026-12-07 — recorded per 1.9/1.14 AC#4)

D-65 literally says auth events are emitted "to the **existing activity log / ops_events**," and puts
a *standalone logging/observability service* out of scope. The owner's decision this session is a
**dedicated `auth_activity_log` table** instead of the `ops_events` sink. This ADR **refines D-65's
"ops_events" wording**: a dedicated table *in the same database*, written through the same
`record_event` seam, is **not** the standalone logging/observability service D-65 still puts out of
scope — so D-65's out-of-scope line stands unchanged; only its store wording is superseded here. The
1.14 ticket's own user requirements also said "90 days in the existing `ops_events` table"; choosing
the dedicated table over that sink is the specific decision the owner made in accepting this ADR.

## Decision

1. **Two stores, two purposes.** Operational auth events (one per flow step/outcome, one per
   state-machine transition) go to a dedicated `public.auth_activity_log`. Tamper-evident security
   events (admin login, revoke, two-step change, lockout, role change, account deletion, signing-key
   change) go to the existing `audit_log`. Different volume, retention, and change rules → separate
   stores. The rejected alternative (fold into `ops_events`) is weighed in Alternatives.
2. **One write path, no silent drop.** Both stores are written only through `record_event` (ADR-0060),
   never a direct table insert. `auth_activity_log` is a **new sink** — an *expand* of the
   `record_event` contract (a new `p_sink` value + routing), same 7-arg signature (additive, not a
   contract change) `[observed: migration 20261207120000 keeps the signature; expand/contract gate green]`.
   The inherited `audit_log` branch that `PERFORM`ed the **never-created** `append_audit_log_entry` and
   `EXCEPTION WHEN undefined_function THEN NULL` (a silent NOP on every audit write) is **replaced** by
   a real call to the append-only writer `public.write_audit_log` — a failed write now RAISES to the
   caller (reported, not swallowed; TR-6).
3. **The fields every operational event carries.** flow; step (or from-state/to-state/event for a
   transition); outcome (start/success/failure); one reason code from the closed list (Feature 1.9,
   tagged system/person/external); the cause tag; one request id that is the same across layers for one
   attempt; and the upstream Supabase/GoTrue code on failures. **No row holds a password, code, token,
   or raw email** — the email is hashed server-side (`public._login_hash`, salted SHA-256) and the raw
   address is stripped from the stored payload.
4. **Retention.** `auth_activity_log` rows carry `expires_at = now()+90 days` and a daily prune deletes
   expired rows (D-7). `audit_log` follows compliance retention, append-only and tamper-evident; it is
   never hard-deleted on the 90-day cycle (D-10/D-20).
5. **Written from the domain flow machine, through the gateway.** The service layer records an event by
   calling the event-store gateway (`data-source/auth-event-log.gateway.ts`), which is the only client
   adapter that reaches `record_event`. Because `record_event` is **service-role only**, the browser
   cannot call it directly (that call would be rejected and the event lost — the very silent-drop this
   ADR forbids). So the gateway posts to the `record-auth-activity` **edge function** (service role),
   which calls `record_event`. The domain never imports the Supabase SDK.
   - **Correlation id:** the edge fn sets the row's `request_id` to the request's `x-trace-id`
     (`getOrCreateTraceId` — a **validated, format-constrained** trace id, minted if absent). It is
     never read from the request body (the body contract has no `request_id` key), so a field cannot
     set it; it is correlation-only, not an identity or trust signal.
   - **Actor is server-derived, never client-supplied:** the row's `actor_id` comes from the **verified
     Authorization JWT** at the edge (or null for a pre-session event), never from the body — a
     `verify_jwt=false` endpoint must not let a caller attribute rows to any user. The client event
     contract has no `actorId` field.
   - **Two migrations, two concerns** (supabase/migrations/CLAUDE.md): `20261207120000` adds the
     `auth_activity_log` sink; `20261207120100` fixes the inherited `audit_log` silent-drop. Each is
     independently applicable and forward-revertible.
6. **Reads do not write a second store.** The daily success rate, health view, and stuck-member lookup
   all read from `auth_activity_log` (grouped by its `event_day`); they never open a second copy. One
   owner for the fact (data ownership).

## Alternatives considered

1. **Fold auth events into `ops_events`.** No new table, and ADR-0060 already makes
   `record_event('ops_events', …)` the one path. Rejected for the operational log: auth's per-step
   volume would crowd the shared ops/email-telemetry sink; auth-specific fields would sit untyped in one
   JSONB payload (slow, fragile daily-rate and stuck-member queries); and one table cannot carry both
   the 90-day operational retention and the longer tamper-evident security retention. Security events
   still reuse `audit_log`.
2. **A brand-new direct-insert writer.** Fastest, but re-creates the second write path ADR-0060 removed
   — exactly how the email telemetry drifted and started returning 400s. Rejected.
3. **Keep the account activity log as-is + add tests.** Does not fix the refused event kinds or the
   swallowed writes (L-5), and leaves no 90-day store. Rejected.

## Consequences

- **Good:** one typed home for every auth event; one write path; no silent drop; clean 90-day
  retention; fast daily-rate/health/stuck-member reads; the XState ADR's dangling reference resolved.
- **Trade-off:** one new table, its prune job, and the gateway + edge seam to build and operate; the
  reason list (Feature 1.9) must exist before the reason-code field is meaningful (it now does).
- **Honest limits:** this *records* events; it does not *alert* (out of scope, D-15/D-66; the later
  observability program, D-65). Tamper evidence covers `audit_log` only; the high-volume, 90-day
  `auth_activity_log` is not tamper-evident by design. A compromised writer role or a Supabase outage
  are residual risks, reduced by least privilege (D-4) and the no-silent-drop report, not claimed closed.
- **Accepted risk — unauthenticated write, no rate limit (judge-arch L-5):** `record-auth-activity` is
  `verify_jwt=false` (pre-session events) like `record-auth-event`, and like it has no rate limiter.
  The 2KB payload cap + strict allowlists + 90-day prune bound the blast radius; adding the shared edge
  rate limiter (`check_edge_rate_limit`, as `edge_rate_limit_test.sql` covers) is a **named follow-up**
  before the first real caller ships, not built for the inert foundation.
- **Dead-until-consumed (judge-arch L-6):** `recordAuthActivity` has no importer yet — it is the seam
  the rebuilt flows call. First consumers: the authenticated flows (session refresh / sign-out / MFA)
  in PRs 2.x/3.x, where per-flow emission + verified-actor attribution become executable.
- **Scope of this PR (foundation):** the store, the `record_event` sink + audit_log fix, the prune +
  cron, the edge seam, the client gateway, and the pgTAP proof are built here. Per-flow event emission
  lands with each flow as it is rebuilt (PRs 2.x/3.x) — those flows do not exist yet, so their
  per-step scenarios stay `@pending` until then.

## Verification

- `supabase/tests/auth_activity_log_test.sql` (pgTAP, 21 assertions): table + RLS; admin-only SELECT
  policy; anon/authenticated cannot INSERT/UPDATE/DELETE; `record_event` round-trips the sink and
  promotes payload keys to columns; **email is hashed server-side and the raw email + request id are
  stripped** (no raw PII); outcome is clamped; the `cause` CHECK rejects an off-list tag; the 90-day
  prune deletes an expired row and keeps a fresh one; **the `audit_log` sink lands a real row (the
  silent NOP is gone)**; anon cannot execute the prune. *(Runs in the `db-test` CI job;
  `[not-assessed locally — needs a migrated DB; verified in CI]`.)*
- Expand/contract + version-collision gates green `[observed 2026-12-07]`.
- `check-db-schema-present` reconciles after the owner's `supabase db push` (hand-applied migration).
- Per-flow event-emission scenarios (TAC-1..10 against real flows) are authored as `@pending` and go
  executable as each flow is rebuilt.

## Real guarantee

The `record_event` single-write-path invariant + the no-silent-drop test + the retention-boundary test
+ the append-only `audit_log` check — not the prose of this ADR.
