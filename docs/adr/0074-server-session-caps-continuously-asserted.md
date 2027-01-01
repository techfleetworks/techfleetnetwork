# ADR 0074 — Server-side Supabase session caps are continuously asserted so they can't silently cut off an active member

- Status: Accepted
- Date: 2026-09-18
- Deciders: TechFleet (owner)
- Note (2027-01-01): originally drafted as ADR-0052; renumbered to 0074 when landed, because 0052 was meanwhile taken by `0052-drop-only-schema-baseline.md`. Same renumber-on-collision convention the index records for 0015 → 0018.
- Related: `.github/workflows/config-preflight.yml` (the drift check this extends, and its Send Email hook step — the exact precedent), ADR-0049 (client single-owner idle policy — this closes its documented "Honest limits" server-side gap), `06-auth-flow-lockdown.skill.md`. Skills: `sre-operational-readiness`, `owasp-secure-coding-bdd`, `release-deployment-safety`.

## Context and problem statement

On 2026-09-18 a member was signed out **while actively working**, at roughly 60 minutes. ADR-0049 established (with tests) that the client idle logic resets on every interaction and therefore cannot hard-cut an active foreground user, and it replaced the client absolute cap with a 7-day backstop. That leaves exactly **one** surface that can end an active member's session at a fixed wall-clock time: the **server-side GoTrue session caps** — `sessions_timebox`, `sessions_inactivity_timeout`, and `jwt_exp` — configured in the **Supabase dashboard**. That config is mutable, lives outside version control, and was named as the untested gap in ADR-0049's "Honest limits." A dashboard `Time-box user sessions` set to ~60 minutes signs out every member on a fixed timer regardless of activity — the exact symptom.

## Decision drivers

- **Fix config problems in config** (CLAUDE.md), not by adding more client guards. The dashboard is the authoritative owner of these caps.
- **A dashboard cap cannot be PR-gated** — pull requests don't change dashboard config, and a live Management-API call on every PR is fragile. The only viable control for out-of-repo mutable config is **continuous assertion**.
- **Detect fast, fail loud, page.** `config-preflight.yml` already does exactly this for other silent-drift classes (the Send Email hook, cron jobs, Vault secrets) and pages Discord on failure.

## Considered options

1. **Document the intended values in a runbook only.** Rejected — relies on humans remembering; the incident is proof that fails.
2. **Manage the config as code (Management-API `PATCH` on merge).** Version-control the intended caps and auto-apply them, closing the _prevention_ gap. Heavier, and it writes to prod auth config — deferred as the natural follow-up; assert first.
3. **Continuously assert the caps in `config-preflight` (chosen).** A new step reads `/config/auth` via the Management API and fails when a cap would cut an active member. Mirrors the Send Email hook check 1:1.

## Decision outcome

**Chosen: Option 3.** `config-preflight.yml` gains a step that, when the Management-API secret is present, reads `GET /v1/projects/<ref>/config/auth`, prints the session-related fields, and **fails** when:

- `sessions_timebox` is a finite value **< 7 days** (604800s) — OFF (null/0) or ≥ 7 days passes. 7 days aligns with ADR-0049's client backstop.
- `sessions_inactivity_timeout` is a finite value **< 60 min** (3600s) — OFF or ≥ the client idle window passes, so the client's _warned_ idle path always fires first.

It prints `jwt_exp` and warns (does not fail) if it is very short (a short access-token lifetime is safe **with** working auto-refresh). The workflow runs daily (07:00 UTC) and on `workflow_dispatch`; a failure is surfaced by the existing Main-failure alert (Discord). The intended state is now recorded in-repo (this ADR + the step's inline policy comment).

## Consequences

**Good**

- A server cap that would cut an active member is caught automatically — within the daily cycle, or immediately via `workflow_dispatch` — and paged. Combined with ADR-0049, the whole session-timeout story (client idle + server caps) is now covered and version-asserted.
- The intended session-cap policy is in version control and reviewed like code; the incident and its floors are documented.

**Trade-offs / honest limits**

- **Detection, not prevention.** This cannot stop a human with dashboard access from setting an unsafe cap; it catches and pages the drift within the daily cycle (or instantly on dispatch). Closing the prevention gap means managing the config as code (Option 2) — the natural follow-up.
- It deliberately does **not** run on PRs (PRs don't change the dashboard; a per-PR live call is fragile), consistent with the other `config-preflight` drift checks.
- The floors (7-day time-box, 60-min inactivity) are policy choices tied to ADR-0049; changing them is an ADR-worthy decision.
- Field names and behavior depend on the Supabase Management API `config/auth` surface; the step prints the raw fields so a rename is visible rather than silently passing.
