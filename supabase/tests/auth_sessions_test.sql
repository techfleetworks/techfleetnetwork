-- pgTAP suite for PR 05a — the device-bound opaque session store.
-- Run: `supabase test db` against a migrated DB. Rolled back at the end.
--
-- Proves, at the DB (the owning layer, ADR-0024), the invariants
-- 20261211120000_auth_sessions_store makes structural:
--   • both tables exist with RLS on (deny-by-default);
--   • NO client role (anon/authenticated) can read or write either table — session rows are reached
--     ONLY by the server (service_role / the D-4 narrow role), and there is NOT even an admin read policy
--     (stricter than auth_activity_log — the secret hash and bound key must never be client-reachable);
--   • the verifier split is enforced: secret_sha256 must be a 64-char hash;
--   • the absolute backstop can never precede the idle deadline (CHECK);
--   • prune removes absolute-expired sessions, long-revoked sessions, and expired jti rows, and keeps
--     fresh ones.

BEGIN;
SELECT plan(23);

-- A test user for the FK (ON DELETE CASCADE from auth.users).
INSERT INTO auth.users (id, email) VALUES ('00000000-0000-4000-8000-000000000001', 'sess-test@example.com');

-- ── 1-4. Tables exist with RLS on.
SELECT has_table('public', 'auth_sessions', 'auth_sessions table exists');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.auth_sessions'::regclass),
  'RLS enabled (deny-by-default) on auth_sessions');
SELECT has_table('public', 'auth_dpop_jti', 'auth_dpop_jti table exists');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.auth_dpop_jti'::regclass),
  'RLS enabled (deny-by-default) on auth_dpop_jti');

-- ── 5-10. No client role may touch either table (deny-by-default + no grant).
SELECT ok(NOT has_table_privilege('anon',          'public.auth_sessions', 'SELECT'),
  'anon cannot SELECT auth_sessions');
SELECT ok(NOT has_table_privilege('authenticated', 'public.auth_sessions', 'SELECT'),
  'authenticated cannot SELECT auth_sessions');
SELECT ok(NOT has_table_privilege('authenticated', 'public.auth_sessions', 'INSERT'),
  'authenticated cannot INSERT auth_sessions');
SELECT ok(NOT has_table_privilege('anon',          'public.auth_dpop_jti', 'SELECT'),
  'anon cannot SELECT auth_dpop_jti');
SELECT ok(NOT has_table_privilege('authenticated', 'public.auth_dpop_jti', 'INSERT'),
  'authenticated cannot INSERT auth_dpop_jti');
-- No CLIENT policy exists — unlike auth_activity_log, session rows are never client-readable. The ONLY
-- policy permitted is one scoped to the server role auth_svc (D-4, added 20261214140000_auth_narrow_role);
-- it names no PostgREST role, so anon / authenticated / admin still cannot read a session row via PostgREST.
SELECT ok(
  NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'auth_sessions'
      AND ('anon'::name = ANY (roles) OR 'authenticated'::name = ANY (roles) OR 'public'::name = ANY (roles))
  ),
  'auth_sessions has NO client-role RLS policy (no PostgREST role — anon/authenticated/admin — may read it)');

-- ── 11. service_role can write a well-formed session (the single server write path).
SET LOCAL role service_role;
SELECT lives_ok(
  $$ INSERT INTO public.auth_sessions
       (lookup_id, secret_sha256, bound_jkt, user_id, audience, idle_expires_at, absolute_expires_at)
     VALUES ('10000000-0000-4000-8000-000000000001', repeat('a',64), 'jkt-1',
             '00000000-0000-4000-8000-000000000001', 'member', now() + interval '8 hours',
             now() + interval '30 days') $$,
  'service_role can INSERT a well-formed session');
RESET role;

-- ── 12. The verifier split: a secret hash that is not 64 chars is rejected (CHECK 23514).
SELECT throws_ok(
  $$ INSERT INTO public.auth_sessions
       (secret_sha256, bound_jkt, user_id, audience, idle_expires_at, absolute_expires_at)
     VALUES ('too-short', 'jkt-x', '00000000-0000-4000-8000-000000000001', 'member',
             now() + interval '1 hour', now() + interval '2 hours') $$,
  '23514', NULL, 'a non-64-char secret hash is rejected (verifier-split integrity)');

-- ── 13. The absolute backstop can never precede the idle deadline (CHECK 23514).
SELECT throws_ok(
  $$ INSERT INTO public.auth_sessions
       (secret_sha256, bound_jkt, user_id, audience, idle_expires_at, absolute_expires_at)
     VALUES (repeat('b',64), 'jkt-y', '00000000-0000-4000-8000-000000000001', 'member',
             now() + interval '2 hours', now() + interval '1 hour') $$,
  '23514', NULL, 'absolute_expires_at < idle_expires_at is rejected');

-- ── 14. An invalid audience is rejected (CHECK 23514).
SELECT throws_ok(
  $$ INSERT INTO public.auth_sessions
       (secret_sha256, bound_jkt, user_id, audience, idle_expires_at, absolute_expires_at)
     VALUES (repeat('c',64), 'jkt-z', '00000000-0000-4000-8000-000000000001', 'guest',
             now() + interval '1 hour', now() + interval '2 hours') $$,
  '23514', NULL, 'an audience outside (member, admin) is rejected');

-- ── 15-18. Prune: expired/long-revoked sessions and expired jti go; fresh ones stay.
SET LOCAL role service_role;
-- an absolute-expired session, a long-revoked session, and a healthy session
INSERT INTO public.auth_sessions
  (lookup_id, secret_sha256, bound_jkt, user_id, audience, issued_at, idle_expires_at, absolute_expires_at, revoked_at)
VALUES
  ('20000000-0000-4000-8000-000000000001', repeat('d',64), 'jkt-exp', '00000000-0000-4000-8000-000000000001',
     'member', now() - interval '31 days', now() - interval '1 hour', now() - interval '1 minute', NULL),
  ('20000000-0000-4000-8000-000000000002', repeat('e',64), 'jkt-rev', '00000000-0000-4000-8000-000000000001',
     'member', now() - interval '40 days', now() + interval '8 hours', now() + interval '30 days', now() - interval '31 days');
INSERT INTO public.auth_dpop_jti (jti, expires_at) VALUES
  ('jti-expired', now() - interval '1 minute'),
  ('jti-fresh',   now() + interval '5 minutes');
RESET role;

SELECT lives_ok($$ SELECT public.prune_auth_sessions() $$, 'prune_auth_sessions runs');
SELECT ok(
  NOT EXISTS (SELECT 1 FROM public.auth_sessions WHERE lookup_id IN
    ('20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002')),
  'prune removes the absolute-expired and long-revoked sessions');
SELECT ok(
  EXISTS (SELECT 1 FROM public.auth_sessions WHERE lookup_id = '10000000-0000-4000-8000-000000000001'),
  'prune keeps the healthy session');
SELECT is(
  (SELECT count(*)::int FROM public.auth_dpop_jti WHERE jti = 'jti-expired'), 0,
  'prune removes the expired jti');
SELECT is(
  (SELECT count(*)::int FROM public.auth_dpop_jti WHERE jti = 'jti-fresh'), 1,
  'prune keeps the fresh jti');

-- ── 19-22. DPoP server-nonce state (20261213120000, expand-only): columns exist, are server-only
-- and bounded. The nonce is per-session state the server rotates on each verify; it must never be
-- client-reachable (it rides the same deny-all RLS + no-grant as the rest of the row) and is length-capped.
SELECT has_column('public', 'auth_sessions', 'last_nonce',    'auth_sessions.last_nonce column exists (server nonce state)');
SELECT has_column('public', 'auth_sessions', 'last_nonce_at', 'auth_sessions.last_nonce_at column exists');
SET LOCAL role service_role;
SELECT lives_ok(
  $$ UPDATE public.auth_sessions SET last_nonce = 'nonce-abc123', last_nonce_at = now()
     WHERE lookup_id = '10000000-0000-4000-8000-000000000001' $$,
  'service_role can rotate the per-session DPoP nonce');
RESET role;
SELECT throws_ok(
  $$ UPDATE public.auth_sessions SET last_nonce = repeat('z', 129)
     WHERE lookup_id = '10000000-0000-4000-8000-000000000001' $$,
  '23514', NULL, 'a last_nonce longer than 128 chars is rejected (bounded nonce state)');

SELECT finish();
ROLLBACK;
