-- pgTAP suite for the auth service narrow Postgres role (D-4 · spike S-secrets / blocker B3).
-- Run: `supabase test db` against a migrated DB. Rolled back at the end.
--
-- Proves, at the DB (the owning layer, ADR-0024), the structural invariants
-- 20261214140000_auth_narrow_role makes true — and so discharges the spike's DB-side exit criteria,
-- moving them from not-assessed to OBSERVED:
--   • auth_svc exists, cannot log in (password set out of band), and inherits nothing;
--   • auth_svc holds EXACTLY the least-privilege grants it needs — the session store, the DPoP replay
--     cache (no UPDATE), and the audit log only via the record_event() seam (no direct table write);
--   • a scoped write (an auth_sessions row) SUCCEEDS as auth_svc;
--   • every out-of-scope object (public.profiles, public.user_roles, auth.users, a DIRECT
--     auth_activity_log write) is DENIED to auth_svc — structurally, by absence of grant.
-- The pooler-connection + performance + limits criterion (#1) is observed at deploy time by the owner
-- (runbook in ADR 20261214-auth-rebuild-narrow-postgres-role); it cannot be proven at the DB layer here.

BEGIN;
SELECT plan(22);

-- A test user for the FK (auth_sessions.user_id REFERENCES auth.users ON DELETE CASCADE).
INSERT INTO auth.users (id, email)
VALUES ('00000000-0000-4000-8000-0000000000a1', 'narrow-role-test@example.com');

-- ── 1-3. The role exists with the safe posture.
SELECT ok(EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth_svc'),
  'auth_svc role exists');
SELECT ok(NOT (SELECT rolcanlogin FROM pg_roles WHERE rolname = 'auth_svc'),
  'auth_svc cannot log in in git — LOGIN + password are set out of band (no secret at rest)');
SELECT ok(NOT (SELECT rolinherit FROM pg_roles WHERE rolname = 'auth_svc'),
  'auth_svc does not inherit privileges from any role membership (NOINHERIT)');

-- ── 4-7. Scoped grants PRESENT on the session store (the server issues/verifies/revokes sessions).
SELECT ok(has_table_privilege('auth_svc', 'public.auth_sessions', 'SELECT'),
  'auth_svc may SELECT auth_sessions');
SELECT ok(has_table_privilege('auth_svc', 'public.auth_sessions', 'INSERT'),
  'auth_svc may INSERT auth_sessions');
SELECT ok(has_table_privilege('auth_svc', 'public.auth_sessions', 'UPDATE'),
  'auth_svc may UPDATE auth_sessions (advance idle deadline, rotate nonce, revoke)');
SELECT ok(has_table_privilege('auth_svc', 'public.auth_sessions', 'DELETE'),
  'auth_svc may DELETE auth_sessions');

-- ── 8-11. DPoP replay cache: SELECT/INSERT/DELETE present, UPDATE deliberately withheld.
SELECT ok(has_table_privilege('auth_svc', 'public.auth_dpop_jti', 'SELECT'),
  'auth_svc may SELECT auth_dpop_jti');
SELECT ok(has_table_privilege('auth_svc', 'public.auth_dpop_jti', 'INSERT'),
  'auth_svc may INSERT auth_dpop_jti');
SELECT ok(has_table_privilege('auth_svc', 'public.auth_dpop_jti', 'DELETE'),
  'auth_svc may DELETE auth_dpop_jti');
SELECT ok(NOT has_table_privilege('auth_svc', 'public.auth_dpop_jti', 'UPDATE'),
  'auth_svc may NOT UPDATE auth_dpop_jti — a used jti is never mutated (least privilege)');

-- ── 12. The log is written through the record_event() seam — EXECUTE on the shared event-writer, not a
--        direct table write (the seam routes to a fixed sink allowlist).
SELECT ok(
  has_function_privilege('auth_svc',
    'public.record_event(text,text,uuid,jsonb,text,text,text)', 'EXECUTE'),
  'auth_svc may EXECUTE record_event() — the shared event-writer seam (audit_log/auth_activity_log/ops_events/ops_metrics)');

-- ── 13-14. The grants are EFFECTIVE under RLS: a permissive policy scoped TO auth_svc exists on each
--           server-only table. Without it, RLS filters every auth_svc command to zero rows and rejects
--           INSERT with 42501 even though the table GRANT is present (the table has no client policy and
--           auth_svc has no BYPASSRLS) — so these two assertions guard the single point that would make the
--           whole role inert at go-live.
SELECT ok(
  EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'auth_sessions'
            AND policyname = 'auth_sessions_svc_all' AND 'auth_svc'::name = ANY (roles)),
  'auth_sessions has a permissive RLS policy scoped to auth_svc (its grants are effective)');
SELECT ok(
  EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'auth_dpop_jti'
            AND policyname = 'auth_dpop_jti_svc_all' AND 'auth_svc'::name = ANY (roles)),
  'auth_dpop_jti has a permissive RLS policy scoped to auth_svc (its grants are effective)');

-- ── 15-19. OUT OF SCOPE is denied BY CONSTRUCTION (no grant exists to revoke).
SELECT ok(NOT has_table_privilege('auth_svc', 'public.profiles', 'SELECT'),
  'auth_svc may NOT SELECT public.profiles');
SELECT ok(NOT has_table_privilege('auth_svc', 'public.profiles', 'INSERT'),
  'auth_svc may NOT INSERT public.profiles');
SELECT ok(NOT has_table_privilege('auth_svc', 'public.user_roles', 'SELECT'),
  'auth_svc may NOT SELECT public.user_roles');
SELECT ok(NOT has_table_privilege('auth_svc', 'public.auth_activity_log', 'INSERT'),
  'auth_svc may NOT write auth_activity_log directly — only via record_event()');
SELECT ok(NOT has_table_privilege('auth_svc', 'auth.users', 'SELECT'),
  'auth_svc may NOT read the auth.users directory (FK inserts still work via the owner-run RI check)');

-- ── 20-22. BEHAVIOURAL proof, acting AS auth_svc: the scoped write works (the RLS policy above makes the
--           INSERT grant effective — this would be 42501 without it); out-of-scope reads raise 42501.
-- The pgTAP runner connects as the superuser `postgres`, which may SET ROLE to any role without membership
-- (the sibling auth_sessions_test.sql relies on the same for service_role). Do NOT grant auth_svc membership
-- to the session login role to "guarantee" the SET ROLE: that terminated the backend in CI and dropped the
-- whole db-test cluster into recovery mode (every suite then failed). The guard
-- check-pgtap-no-role-self-grant.mjs now blocks that role-self-grant pattern.
SET LOCAL role auth_svc;

SELECT lives_ok(
  $$ INSERT INTO public.auth_sessions
       (lookup_id, secret_sha256, bound_jkt, user_id, audience, idle_expires_at, absolute_expires_at)
     VALUES ('a0000000-0000-4000-8000-0000000000a1', repeat('a', 64), 'jkt-narrow',
             '00000000-0000-4000-8000-0000000000a1', 'member',
             now() + interval '8 hours', now() + interval '30 days') $$,
  'auth_svc CAN insert a well-formed session row (scoped write succeeds)');

SELECT throws_ok(
  $$ SELECT 1 FROM public.profiles LIMIT 1 $$,
  '42501', NULL,
  'auth_svc CANNOT read public.profiles — permission denied (structurally out of scope)');

SELECT throws_ok(
  $$ SELECT 1 FROM public.user_roles LIMIT 1 $$,
  '42501', NULL,
  'auth_svc CANNOT read public.user_roles — permission denied (structurally out of scope)');

RESET role;

SELECT finish();
ROLLBACK;
