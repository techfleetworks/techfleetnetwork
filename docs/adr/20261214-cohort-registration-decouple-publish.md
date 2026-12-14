# 20261214 — A cohort's public visibility is driven by registration_status alone; publish is not a gate

- Status: Accepted
- Date: 2026-12-14
- Deciders: product owner (mdenner), engineering
- Supersedes: 20261125-cohort-registration-open-invariant (the publish half of its invariant)
- Amends: ADR-0061 (cohort registration_status / the publish↔registration orthogonality), 20261126-cohorts-born-published
- Related: 20261118-public-classes-pages (B10), 20261116-public-class-gateway

## Context and problem statement

A cohort has two axes (ADR-0061): a **publish** status (`draft → pending_review → published →
archived/cancelled`) and a **registration** status (`coming_soon → register_now → live → finished`).
20261125 coupled them: the register-OPEN states (`register_now`/`live`) were reachable only on a
`published`, not-ended cohort, because the public gateways filtered cohorts to
`status='published' AND end_date>=today`.

20261126 then made cohorts **born published** and **removed the per-cohort publish button** (publishing
is the class's job, not the cohort's). That combination left a trap: a cohort created **before** the
born-published default is still `status='draft'`, and there is now **no UI to publish it**. So it can
never be set to Register Now and never appears publicly — permanently stuck. This was reported in
production: the **January 2027** cohort could not be opened for registration, its Register Now / Live
options greyed out as "— publish first" with no publish button to satisfy them.

The publish axis had become a **dead gate**: born-published makes it always `published` for new
cohorts, while old cohorts are trapped at `draft` with no escape. Owner direction (mdenner, 2026-12-14):
*"make it so that no one has to publish the cohort — we can just change the statuses to make it show up
on the registration of the class."*

## Decision

**Remove PUBLISH from the cohort public-visibility contract. `registration_status` (plus "not ended")
is the sole driver of whether a cohort is publicly visible and can be opened.** The publish `status`
column stays — it still scopes owner table-edit RLS — but it no longer gates visibility or register-open.

Define one public-visibility predicate, used identically on the read and the write side:

```
publicly-relevant(cohort) := status NOT IN ('archived','cancelled')   -- not terminal
                             AND end_date >= current_date              -- not ended
```

- **Read side (gateways).** `public-classes` and `public-class-detail` drop the `cohorts.status =
  'published'` filter and filter cohorts to `publicly-relevant` (not terminal, not ended). The client's
  single `cohortPublicEnrollment` mapping (unchanged) then derives `open | coming_soon | closed` from
  `registration_status`. The **class** itself must still be `published` (its own, still-working publish
  flow) — that is unchanged and out of scope.
- **Write side (the invariant).** The register-open guard in both
  `set_cohort_registration_status` (the RPC, friendly error) and `cohorts_validate` (the table trigger,
  the real floor for every writer) rejects `register_now`/`live` unless the cohort is `publicly-relevant`.
  Publish status is no longer part of it: a `draft`/`pending_review`/`published` cohort can all be opened;
  an `archived`/`cancelled`/ended one cannot.

Because the same predicate gates both sides, a stored "open" still can never land on a cohort the
gateways would hide — the **false negative** 20261125 closed ("I opened enrollment but it shows not
open") stays structurally impossible. We dropped the publish half of the predicate on **both** sides
together, so read and write still mirror exactly; we did not weaken the mirror, we narrowed it.

## Why this is the right shape

- **It removes the trap at its source.** The thing that broke was a publish gate with no publish
  affordance. Deleting the gate (not adding a backfill or a new button) means no cohort can be stuck
  again, and no dormant publish axis remains to desync.
- **No bulk backfill.** Pre-existing `draft` cohorts (January 2027) become openable and visible by
  registration_status alone — we never have to mass-flip `status`, which is what the owner wanted to
  avoid in the first place (it would have been an opaque data change).
- **Owners get a real "hide".** Terminal states (`archived`/`cancelled`) and ended cohorts are filtered
  out, so archiving/cancelling a cohort is the explicit way to remove it from the public page.

## Honest limits

1. **Behavior change — surfaced deliberately.** Any **non-terminal, future-dated** cohort under a
   **published class** is now publicly visible by its registration_status, where before it also had to be
   `published`. A `coming_soon` draft cohort now shows publicly as "Opening soon". This is the intended
   effect ("change the statuses to make it show up"), but it means half-built draft cohorts under a
   published class are no longer hidden by being unpublished — set them `coming_soon` (shown as opening
   soon), or archive/cancel them to hide them.
2. **The class gate stays.** A cohort shows only if its parent **class** is published. The reported
   January 2027 cohort will show once (a) this ships and (b) its class is published.
3. **Deploy skew (expand-only, safe).** The migrations only *relax* the guard, so they are safe to apply
   before the gateway change ships: the old gateway keeps filtering to `published`, merely hiding a
   newly-openable draft cohort until the edge deploy lands — a transient visibility lag, never a break,
   and self-healing. (ADR-0026 expand/contract.)
4. **Edge cache.** The gateways cache with `stale-while-revalidate=86400`, so a correct change can be
   masked by a stale edge copy briefly — a propagation-latency follow-up, not a correctness gap.

## Verification

- **pgTAP** (`cohort_registration_status_test.sql`, `db-test` job): `register_now`/`live` on a **draft,
  future** cohort → now **allowed** (the unstick); on an **ended** cohort → rejected (`23514`); on a
  **cancelled** (terminal) cohort → rejected; on a published, future cohort → allowed. Plus the existing
  owner/admin/outsider authorization cases.
- **vitest** (`cohort.test.ts`): `canOpenRegistration` allows any non-terminal + future cohort, rejects
  archived/cancelled and past/missing end dates — mirroring the DB guard one-for-one.
- **Deno** (`public-class-detail/lib.test.ts`): the §6 anon field allowlist is unchanged (no new column
  exposed by dropping the publish filter).
- **BDD** (`cohort-publish-registration.feature`, `public-class-detail.feature`): scenarios updated to
  the publish-decoupled behavior (draft can open; ended/terminal cannot; gateway returns non-terminal
  not-ended cohorts regardless of publish status).

## Consequences

- Changed: migrations `20261214120000` (RPC) + `20261214120100` (trigger); edge functions
  `public-classes`, `public-class-detail`; `validators/cohort.ts` (`canOpenRegistration`);
  `CohortRegistrationStatusControl` (the disabled-reason copy, no longer "publish first"). Tests + BDD +
  this ADR in the same change.
- The migrations reach prod via the **migration workflow** (ADR-0045, GitHub → Actions → "Deploy
  migrations" → push on merge), NOT the SQL Editor; the edge functions via `deploy-edge-functions.yml`.
- Follow-up (not blocking): the public-gateway cache SWR window (shorten or bust-on-write).
