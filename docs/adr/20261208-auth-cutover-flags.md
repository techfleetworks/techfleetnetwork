# 20261208 — Auth rebuild: per-flow cutover flags (reuse ADR-0021)

- Status: Accepted
- Date: 2026-12-08
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — PR 04 "Auth service skeleton"; Decision Tracking D-52 (two PRs per flow: build behind a flag, then cutover)
- Related: 0021-observability-rollout-feature-flags (the feature-flag mechanism this reuses), 20261208-auth-rebuild-ports-and-adapters (the skeleton), 20261106-unfreeze-auth-layer (the strangler rollout)

## Context

The rebuild switches each flow on behind its own flag, then flips and deletes the old flow (D-52,
two PRs per flow). The release plan cites "ADR 20261106 / ADR 20261108" for feature-flag plumbing, but
neither concerns flags — that is a placeholder. `[observed: both ADRs read 2026-12-08 — activity-log and
unfreeze, no flag mechanism]` The repo already has one canonical flag mechanism, ADR-0021
`public.feature_flags`: a kill-switch (`enabled`) plus a dial (`rollout_percent`), read on the client via
`src/services/feature-flags.service.ts` (`isFeatureEnabled`, `useFeatureFlag`, FNV-1a `hashBucket`,
safe-default OFF) and on the edge via `supabase/functions/_shared/feature-flags.ts` (`flagEnabled`).
`[observed: feature-flags.service.ts read 2026-12-08 — absent/killed/failed-fetch all resolve false]`

The skeleton needs the **vocabulary** of per-flow switches so later PRs flip a known key, without turning
anything on now.

## Decision

Reuse ADR-0021. Do **not** build a second flag system.

1. **One flag key per flow**, declared as a frozen constant registry in the rebuild
   (`domain/cutover-flags.ts`): `auth_signin`, `auth_signup`, `auth_confirm`, `auth_reset`,
   `auth_signout`, `auth_two_step`, `auth_refresh`, keyed by flow. The registry is the single list of
   legal keys; a typo is a compile error, not a silently-OFF flag.
2. **Read them only through the existing helpers** — `isFeatureEnabled(key, userId)` /
   `useFeatureFlag(key)` on the client, `flagEnabled(...)` on the edge. No new read path.
3. **No DB rows in PR 04.** A key with no `feature_flags` row resolves to the safe default OFF (ADR-0021),
   so declaring the keys is enough to keep the skeleton inert — no migration, no schema change, nothing to
   accidentally enable. The flow PR that first ramps a flow inserts its row (expand-only) and dials
   `rollout_percent` up.

## Considered options

1. **Reuse ADR-0021 `feature_flags`, declare the key registry, add no rows (chosen).** One flag system;
   the skeleton stays inert because absent → OFF; later PRs ramp by inserting a row. Cost: the keys exist
   before the flows do (a short-lived list of switches with nothing behind them yet).
2. **A new auth-specific flag table / env-var gating.** Rejected: a second flag system to keep in sync
   with ADR-0021, duplicating the dial, the hash-bucket cohorting, and the safe-default logic — the
   "don't hand-roll what exists" drift.
3. **Insert all the `feature_flags` rows now (enabled=false).** Rejected for PR 04: a schema/data change
   with no consumer yet; absent-resolves-OFF already gives inertness, so the rows are deferred to the flow
   PR that needs one — keeping PR 04 a pure code skeleton with zero production data change.

## Consequences

- **One flag mechanism across the app**; the auth cutover rides the same dial, cohorting, and safe-default
  as every other ADR-0021 flag, read through the same two helpers.
- **The skeleton is inert by construction**: every `auth_<flow>` key resolves OFF (no row), so no live
  behavior changes for the 767 users. Proven by the inertness check in the PR.
- **A typo can't create a silently-dead flag**: the frozen key registry is the only legal source of keys,
  so a mistyped key fails to compile instead of resolving OFF forever.
- **Honest limit.** The registry does not itself prove a key is wired to a flow — that binding lands with
  each flow PR; here the keys exist as the agreed vocabulary only.
- **Confirmation.** A unit test asserts every registry key resolves OFF with no snapshot / no row
  (safe-default), and that the key set matches the flows. No `feature_flags` schema or data is touched by
  this PR.
