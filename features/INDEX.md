# BDD feature index

The repo's Gherkin `.feature` files are the single source of truth for behaviour. This index is the
human-readable view of the centralized datastore `features/bdd-index.json`, which is **generated from
the feature files** by `scripts/ci/emit-bdd-index.mjs` and reconciled on every CI run by
`scripts/ci/check-bdd-runner.mjs` (the build fails if this page / the JSON drifts from the feature
files). Do not hand-edit the JSON; regenerate with `node scripts/ci/emit-bdd-index.mjs --json`.

See `docs/adr/20261110-gherkin-executable-runner.md` for why this exists (re-audit RP-G / BDD-1/2:
the scenarios were documentation with no executable runner).

## How to run

```bash
npm run test:bdd         # strict runner — the EXECUTABLE subset (not @pending; auth now runs here)
npm run test:bdd:all     # whole set incl. @pending — a worklist of undefined steps, not a gate
```

Strict mode means an **undefined or pending step is a hard failure** — a scenario that is not wired
to real code cannot pass.

## Status vocabulary

| Status       | Meaning                                                                                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `executable` | Every scenario is wired to step definitions and runs in the strict `test:bdd` gate.                                                                             |
| `partial`    | Some scenarios run; the rest are scenario-level `@pending` (tracked below).                                                                                     |
| `pending`    | Committed spec; step definitions not yet wired. Excluded from the gate via `not @pending`, **never silently** — it is listed here and counted in the datastore. |

`@auth` is a **category tag**, not a status: since ADR `20261206-auth-rebuild-test-cutover` the auth
rebuild owns and wires its own features, so an `@auth` feature runs in this gate like any other (its
status is `executable` / `partial` / `pending` by the same rules). The old `excluded-auth` status is
retired. `check-bdd-runner` now asserts the **inverse**: whenever any `@auth` feature exists, at least
one must execute — the auth behavioural contract must never silently revert to zero live coverage.

## Audiences (declared enumeration)

Every feature maps to one or more audiences from this controlled vocabulary (enforced: a feature with
no audience mapping fails `check-bdd-runner`):

- **anonymous** — unauthenticated visitor (e.g. public class / course catalog pages).
- **authenticated** — a signed-in Tech Fleet member (chat, hand-off, uploads).
- **admin** — operator / admin actions (session revocation, admin tooling).
- **api-consumer** — an external system POSTing to a webhook (Resend delivery events).
- **partner** — a third-party surface the member reaches through (Discord, Figma).
- **internal** — platform-internal callers / shared library surface (`_shared/*`).

## Features

| Status     | Exec / Total | Domain               | Feature                                                                                              | Audiences                       |
| ---------- | ------------ | -------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------- |
| partial    | 4 / 7        | auth-rebuild         | [activity-log](../src/features/auth-rebuild/domain/activity-log/auth-activity-log.feature)           | anonymous, authenticated, admin |
| executable | 3 / 3        | auth-rebuild         | [auth-settings-registry](../src/features/auth-rebuild/auth-settings-registry.feature)                | authenticated, admin            |
| executable | 41 / 41      | auth-rebuild         | [confirm-signup](../src/features/auth-rebuild/flows/confirm-signup.feature)                          | anonymous, internal             |
| pending    | 0 / 8        | auth-rebuild         | [data-access-bff](../src/features/auth-rebuild/data-access-bff.feature)                              | authenticated, admin            |
| pending    | 0 / 9        | auth-rebuild         | [enumeration-resistance](../src/features/auth-rebuild/flows/enumeration-resistance.feature)          | anonymous, internal             |
| executable | 21 / 21      | auth-rebuild         | [finish-joining](../src/features/auth-rebuild/flows/finish-joining.feature)                          | anonymous, admin                |
| partial    | 35 / 45      | auth-rebuild         | [google-oauth](../src/features/auth-rebuild/flows/google-oauth.feature)                              | anonymous, authenticated, admin |
| pending    | 0 / 10       | auth-rebuild         | [mfa-two-step](../src/features/auth-rebuild/flows/mfa-two-step.feature)                              | authenticated, admin            |
| pending    | 0 / 8        | auth-rebuild         | [password-reset-complete](../src/features/auth-rebuild/flows/password-reset-complete.feature)        | anonymous, authenticated, admin |
| pending    | 0 / 8        | auth-rebuild         | [password-reset-request](../src/features/auth-rebuild/flows/password-reset-request.feature)          | anonymous                       |
| partial    | 4 / 5        | auth-rebuild         | [reason-codes](../src/features/auth-rebuild/domain/reason-codes/reason-codes.feature)                | anonymous, authenticated, admin |
| pending    | 0 / 6        | auth-rebuild         | [recovery-link](../src/features/auth-rebuild/flows/recovery-link.feature)                            | anonymous                       |
| executable | 6 / 6        | auth-rebuild         | [service-skeleton](../src/features/auth-rebuild/service-skeleton.feature)                            | anonymous, authenticated, admin |
| executable | 6 / 6        | auth-rebuild         | [session-binding](../src/features/auth-rebuild/session-binding.feature)                              | authenticated, admin            |
| pending    | 0 / 11       | auth-rebuild         | [session-lifecycle](../src/features/auth-rebuild/flows/session-lifecycle.feature)                    | authenticated, admin            |
| partial    | 10 / 12      | auth-rebuild         | [settings-as-code](../src/features/auth-rebuild/settings-as-code.feature)                            | authenticated, admin            |
| pending    | 0 / 10       | auth-rebuild         | [sign-in](../src/features/auth-rebuild/flows/sign-in.feature)                                        | anonymous, admin                |
| pending    | 0 / 8        | auth-rebuild         | [sign-out](../src/features/auth-rebuild/flows/sign-out.feature)                                      | authenticated, admin            |
| partial    | 38 / 44      | auth-rebuild         | [sign-up](../src/features/auth-rebuild/flows/sign-up.feature)                                        | anonymous, admin                |
| pending    | 0 / 9        | classes              | [cohort-publish-registration](../src/features/classes/cohort-publish-registration.feature)           | authenticated, admin            |
| pending    | 0 / 3        | _shared              | [announcement-reach](../supabase/functions/_shared/email/announcement-reach.feature)                 | admin, internal                 |
| pending    | 0 / 3        | _shared              | [announcement-batch-enqueue](../supabase/functions/_shared/email/announcement-batch-enqueue.feature) | admin, internal                 |
| pending    | 0 / 14       | _shared              | [figma-extract](../supabase/functions/_shared/figma-extract.feature)                                 | authenticated, partner          |
| executable | 5 / 5        | _shared              | [html-to-text](../supabase/functions/_shared/html-to-text.feature)                                   | authenticated, internal         |
| partial    | 3 / 4        | _shared              | [prompt-injection](../supabase/functions/_shared/prompt-injection.feature)                           | authenticated, internal         |
| pending    | 0 / 3        | _shared              | [session-revocation](../supabase/functions/_shared/session-revocation.feature)                       | authenticated, admin            |
| pending    | 0 / 16       | discord-interactions | [fleety-2.1-discord](../supabase/functions/discord-interactions/fleety-2.1-discord.feature)          | authenticated, partner          |
| pending    | 0 / 12       | fleety-extract       | [fleety-2.2-f-uploads](../supabase/functions/fleety-extract/fleety-2.2-f-uploads.feature)            | authenticated                   |
| pending    | 0 / 5        | handoff-download     | [handoff-download](../supabase/functions/handoff-download/handoff-download.feature)                  | authenticated                   |
| pending    | 0 / 14       | handoff-produce      | [handoff-produce](../supabase/functions/handoff-produce/handoff-produce.feature)                     | authenticated                   |
| pending    | 0 / 12       | handoff-submit       | [handoff-submit](../supabase/functions/handoff-submit/handoff-submit.feature)                        | authenticated                   |
| pending    | 0 / 16       | public-class-detail  | [public-class-detail](../supabase/functions/public-class-detail/public-class-detail.feature)         | anonymous, admin, authenticated |
| pending    | 0 / 8        | public-courses       | [public-courses](../supabase/functions/public-courses/public-courses.feature)                        | anonymous, authenticated        |
| pending    | 0 / 10       | resend-webhook       | [resend-webhook](../supabase/functions/resend-webhook/resend-webhook.feature)                        | api-consumer, internal          |
| pending    | 0 / 13       | techfleet-chat       | [fleety-modes](../supabase/functions/techfleet-chat/fleety-modes.feature)                            | authenticated                   |

**Totals: 35 features, 408 scenario definitions — 176 executable, 232 pending.**

> The 11 `auth-rebuild/flows/*` features are committed `@pending` specs authored from the Auth
> Refactor Decision Record (D-1..D-80) + the D-72 value registry
> (ADR `20261206-auth-rebuild-test-cutover`). Each goes executable as its flow's rebuild lands
> (D-5 build order). `check-bdd-runner` holds the auth contract live: the settings registry executes
> now, so auth coverage can never silently drop to zero while these specs are wired in.

> Scenario-definition counts: a `Scenario Outline` counts as one definition here but the strict
> runner expands it per `Examples` row. `prompt-injection` (3 executable definitions) runs as 10
> executed cases; `auth-settings-registry` (3 executable definitions — one of them a 4-example
> outline) runs as 6 executed cases. The datastore counts definitions; the runner counts expanded cases.

## Pending backlog (tracked, not dropped)

The 220 pending scenarios are real committed specs awaiting step definitions (98 of them the auth
rebuild flow specs, which land executable per the D-5 build order). They need the Deno /
Supabase / live-upstream surface the pure `_shared` modules do not, so they are implemented behind
their own harness as the edge-function test surface grows. `npm run test:bdd:all` surfaces their
undefined steps on demand. Scenario-level pending today:

- `prompt-injection` → "A second prompt-injection implementation cannot be merged" asserts the
  single-owner **CI guard** (`check-single-prompt-injection-owner.mjs`), already proven by that
  guard's own smoke test; wiring it into cucumber (exec the guard) is backlog.
