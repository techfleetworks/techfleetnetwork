-- pgTAP suite for Feature 1.14 — the dedicated auth activity log.
-- Run: `supabase test db` against a migrated DB. Rolled back at the end.
--
-- Proves the invariants the migration 20261207120000_auth_activity_log makes
-- structural, each at the DB (its owning layer, ADR-0024):
--   • the store exists, RLS is on, and only service_role may write (no client inserts);
--   • the ONLY write path is record_event(sink='auth_activity_log') — payload keys
--     are promoted to columns, the email is hashed server-side (public._login_hash),
--     and the raw email + correlation id are stripped from the stored bag (no raw PII);
--   • outcome is clamped (a bad value can never raise a CHECK into the auth flow);
--   • the cause CHECK rejects an off-list cause tag (D-6 integrity);
--   • 90-day retention actually prunes (an expired row goes, a fresh row stays);
--   • the audit_log sink is NO LONGER a silent NOP (TR-6) — record_event('audit_log', …)
--     routes to the real append-only writer public.write_audit_log and a row lands. (That fix ships
--     in migration 20261207120100_record_event_audit_log_no_silent_drop; this suite runs against the
--     fully-migrated DB, so tests 21-22 assert the post-fix state.)

BEGIN;
SELECT plan(22);

-- ── 1-2. The store exists with RLS on (deny-by-default).
SELECT has_table('public', 'auth_activity_log', 'auth_activity_log table exists');
SELECT ok(
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.auth_activity_log'::regclass),
  'RLS enabled (deny-by-default) on auth_activity_log');

-- ── 3. Admin-only SELECT policy is present (reads are gated on has_role admin).
SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'auth_activity_log'
      AND policyname = 'auth_activity_log_admin_select' AND cmd = 'SELECT'),
  'admin-only SELECT policy exists');

-- ── 4-7. No client may write: anon/authenticated hold no INSERT/UPDATE/DELETE.
SELECT ok(NOT has_table_privilege('anon',          'public.auth_activity_log', 'INSERT'),
  'anon cannot INSERT into auth_activity_log');
SELECT ok(NOT has_table_privilege('authenticated', 'public.auth_activity_log', 'INSERT'),
  'authenticated cannot INSERT into auth_activity_log');
SELECT ok(NOT has_table_privilege('authenticated', 'public.auth_activity_log', 'UPDATE'),
  'authenticated cannot UPDATE auth_activity_log');
SELECT ok(NOT has_table_privilege('authenticated', 'public.auth_activity_log', 'DELETE'),
  'authenticated cannot DELETE from auth_activity_log');

-- ── 8. The single write path round-trips as service_role (no direct insert needed).
SET LOCAL role service_role;
SELECT lives_ok(
  $$ SELECT public.record_event(
       'auth_activity_log', 'submitted', NULL,
       '{"request_id":"trace-abc123","flow":"sign_in","step":"password",
         "to_state":"checking","outcome":"failure","reason_code":"invalid_credentials",
         "cause":"person","upstream_code":"invalid_grant","email":" User@Example.COM "}'::jsonb,
       'warn', 'auth', NULL) $$,
  'record_event(auth_activity_log, …) writes via the single path as service_role');
RESET role;

-- ── 9-11. Promoted columns carry the known keys.
SELECT is(
  (SELECT flow FROM public.auth_activity_log WHERE request_id = 'trace-abc123'),
  'sign_in', 'flow is promoted to its column');
SELECT is(
  (SELECT outcome FROM public.auth_activity_log WHERE request_id = 'trace-abc123'),
  'failure', 'outcome is promoted to its column');
SELECT is(
  (SELECT cause FROM public.auth_activity_log WHERE request_id = 'trace-abc123'),
  'person', 'cause tag is promoted to its column');

-- ── 12-14. No raw PII: email is hashed server-side; raw email + request_id are
-- stripped from the stored payload bag.
SELECT is(
  (SELECT email_hash FROM public.auth_activity_log WHERE request_id = 'trace-abc123'),
  public._login_hash('User@Example.COM'),
  'email_hash is the salted server-side hash of the (normalized) email');
SELECT is(
  (SELECT email_domain FROM public.auth_activity_log WHERE request_id = 'trace-abc123'),
  'example.com', 'email_domain is kept for aggregates (lower-cased)');
SELECT ok(
  (SELECT payload FROM public.auth_activity_log WHERE request_id = 'trace-abc123')
    = '{"flow":"sign_in","step":"password","to_state":"checking","outcome":"failure","reason_code":"invalid_credentials","cause":"person","upstream_code":"invalid_grant"}'::jsonb,
  'stored payload has NO raw email and NO request_id (both stripped — no raw PII persisted)');

-- ── 15-16. Outcome clamp: a bad outcome can never raise a CHECK into the caller.
SET LOCAL role service_role;
SELECT lives_ok(
  $$ SELECT public.record_event(
       'auth_activity_log', 'weird', NULL,
       '{"request_id":"trace-clamp","flow":"sign_in","outcome":"not-a-real-outcome"}'::jsonb,
       'info', 'auth', NULL) $$,
  'a bad outcome does not raise — it is clamped, not rejected');
RESET role;
SELECT is(
  (SELECT outcome FROM public.auth_activity_log WHERE request_id = 'trace-clamp'),
  'failure', 'an unknown outcome is clamped to failure');

-- ── 17. The cause CHECK rejects an off-list cause tag (23514 = check_violation).
SELECT throws_ok(
  $$ INSERT INTO public.auth_activity_log (flow, event, cause) VALUES ('sign_in','x','aliens') $$,
  '23514', NULL,
  'an off-list cause tag is rejected by the CHECK constraint');

-- ── 18-19. 90-day retention actually prunes: an expired row goes, a fresh row stays.
INSERT INTO public.auth_activity_log (flow, event, request_id, expires_at)
  VALUES ('sign_in', 'old',   'trace-expired', now() - interval '1 day');
INSERT INTO public.auth_activity_log (flow, event, request_id, expires_at)
  VALUES ('sign_in', 'fresh', 'trace-fresh',   now() + interval '1 day');
SET LOCAL role service_role;
SELECT lives_ok($$ SELECT public.prune_auth_activity_log() $$, 'prune runs as service_role');
RESET role;
SELECT ok(
  NOT EXISTS (SELECT 1 FROM public.auth_activity_log WHERE request_id = 'trace-expired')
  AND   EXISTS (SELECT 1 FROM public.auth_activity_log WHERE request_id = 'trace-fresh'),
  'prune deletes the expired row and keeps the fresh row');

-- ── 20. Least privilege: anon cannot execute the prune function.
SELECT ok(
  NOT has_function_privilege('anon', 'public.prune_auth_activity_log()', 'execute'),
  'anon cannot execute prune_auth_activity_log');

-- ── 21-22. The audit_log sink is NO LONGER a silent NOP (TR-6): record_event routes
-- to the real append-only writer public.write_audit_log and a row actually lands.
SET LOCAL role service_role;
SELECT lives_ok(
  $$ SELECT public.record_event(
       'audit_log', 'auth_activity_audit_test', NULL,
       '{"changed_fields":["password"],"reason":"pgtap no-silent-drop proof"}'::jsonb,
       'info', 'auth', 'rec-xyz') $$,
  'record_event(audit_log, …) routes to write_audit_log (no silent NOP)');
RESET role;
SELECT is(
  (SELECT count(*)::int FROM public.audit_log WHERE event_type = 'auth_activity_audit_test'),
  1,
  'the audit_log write actually landed one row (the old append_audit_log_entry NOP is gone)');

SELECT * FROM finish();
ROLLBACK;
