-- pgTAP: cohort registration_status column + set_cohort_registration_status() authorization (ADR-0061).
-- Run: `supabase db test`. Proves registration_status exists as the right shape and that the write
-- path (set_cohort_registration_status) is owner-or-admin ONLY, and works on a PUBLISHED cohort --
-- the case the table RLS forbids for owners (it limits owner UPDATE to draft|pending_review). Attacks
-- the RPC as each role: owner-teacher, other-teacher, admin, outsider. Runs in a rolled-back txn.

BEGIN;
SELECT plan(18);

-- ── Column shape ───────────────────────────────────────────────────────────────
SELECT has_column('public', 'cohorts', 'registration_status', 'cohorts.registration_status exists');
SELECT col_type_is('public', 'cohorts', 'registration_status', 'cohort_registration_status', 'registration_status is cohort_registration_status');
SELECT col_not_null('public', 'cohorts', 'registration_status', 'registration_status is NOT NULL');
SELECT col_default_is('public', 'cohorts', 'registration_status', 'coming_soon', 'registration_status defaults coming_soon');

-- The cohort read paths are the `authenticated` role via cohorts.select('*'); a hidden column would
-- read undefined and the badge/dropdown would silently break.
SELECT ok(
  has_column_privilege('authenticated', 'public.cohorts', 'registration_status', 'SELECT'),
  'authenticated can SELECT cohorts.registration_status (cohort read path)'
);

-- ── Fixtures ─────────────────────────────────────────────────────────────────
-- Disable validation/slug triggers for deterministic setup; FKs are all valid.
SET session_replication_role = replica;

-- T=owner-teacher, O=other-teacher, A=admin, X=outsider.
INSERT INTO auth.users (id, email) VALUES
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'teacher@example.com'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'other-teacher@example.com'),
  ('dddddddd-dddd-dddd-dddd-dddddddddddd', 'admin@example.com'),
  ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'outsider@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (user_id, email) VALUES
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'teacher@example.com'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'other-teacher@example.com'),
  ('dddddddd-dddd-dddd-dddd-dddddddddddd', 'admin@example.com'),
  ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'outsider@example.com')
ON CONFLICT (user_id) DO NOTHING;

INSERT INTO public.user_roles (user_id, role) VALUES
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'teacher'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'teacher'),
  ('dddddddd-dddd-dddd-dddd-dddddddddddd', 'admin')
ON CONFLICT DO NOTHING;

-- Class C owned by T; a PUBLISHED cohort (the case owners cannot UPDATE under table RLS).
INSERT INTO public.classes (id, owner_user_id, track, title, slug, summary, status)
VALUES ('11111111-0000-0000-0000-000000000000', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        'basic_training', 'Test Class', 'test-class-cohort-registration-status',
        'A test class used by the cohort registration-status pgTAP suite.', 'published');

INSERT INTO public.cohorts (id, class_id, label, start_date, end_date, timezone, registration_url, status, registration_status)
VALUES ('55555555-0000-0000-0000-000000000000', '11111111-0000-0000-0000-000000000000',
        'Cohort 1', CURRENT_DATE, CURRENT_DATE + 30, 'UTC', 'https://example.com/register',
        'published', 'coming_soon');

-- For the registration-open invariant (publish-DECOUPLED, ADR 20261214): a DRAFT future cohort (now
-- OPENABLE — publish no longer gates it), a PUBLISHED-but-ENDED cohort and a CANCELLED future cohort
-- (both still rejected — they are filtered out of the public gateways: ended / terminal).
INSERT INTO public.cohorts (id, class_id, label, start_date, end_date, timezone, registration_url, status, registration_status)
VALUES
  ('66666666-0000-0000-0000-000000000000', '11111111-0000-0000-0000-000000000000',
   'Draft Cohort', CURRENT_DATE, CURRENT_DATE + 30, 'UTC', 'https://example.com/register',
   'draft', 'coming_soon'),
  ('77777777-0000-0000-0000-000000000000', '11111111-0000-0000-0000-000000000000',
   'Ended Cohort', CURRENT_DATE - 60, CURRENT_DATE - 1, 'UTC', 'https://example.com/register',
   'published', 'coming_soon'),
  ('88888888-0000-0000-0000-000000000000', '11111111-0000-0000-0000-000000000000',
   'Cancelled Cohort', CURRENT_DATE, CURRENT_DATE + 30, 'UTC', 'https://example.com/register',
   'cancelled', 'coming_soon');

SET session_replication_role = default;

-- ── Authorization (attack the RPC as each role) ────────────────────────────────
-- 6. The owner-teacher CAN set the registration status on a PUBLISHED cohort (the whole point).
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claims" = '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}';
SELECT lives_ok(
  $$ SELECT public.set_cohort_registration_status('55555555-0000-0000-0000-000000000000', 'live') $$,
  'owner can set registration_status on a published cohort (post-publication path)');
RESET ROLE;

-- 7. …and it actually changed.
SELECT is(
  (SELECT registration_status::text FROM public.cohorts WHERE id = '55555555-0000-0000-0000-000000000000'),
  'live', 'registration_status was updated to live');

-- 8. A different teacher (not the owner) CANNOT.
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claims" = '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated"}';
SELECT throws_ok(
  $$ SELECT public.set_cohort_registration_status('55555555-0000-0000-0000-000000000000', 'finished') $$,
  'P0001', NULL, 'a non-owner teacher cannot set the registration status');
RESET ROLE;

-- 9. An admin CAN.
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claims" = '{"sub":"dddddddd-dddd-dddd-dddd-dddddddddddd","role":"authenticated"}';
SELECT lives_ok(
  $$ SELECT public.set_cohort_registration_status('55555555-0000-0000-0000-000000000000', 'finished') $$,
  'an admin can set the registration status of any cohort');
RESET ROLE;

-- 10. An unrelated outsider CANNOT.
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claims" = '{"sub":"eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee","role":"authenticated"}';
SELECT throws_ok(
  $$ SELECT public.set_cohort_registration_status('55555555-0000-0000-0000-000000000000', 'live') $$,
  'P0001', NULL, 'an outsider cannot set the registration status');
RESET ROLE;

-- 11. An unknown cohort id is rejected (not a silent no-op).
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claims" = '{"sub":"dddddddd-dddd-dddd-dddd-dddddddddddd","role":"authenticated"}';
SELECT throws_ok(
  $$ SELECT public.set_cohort_registration_status('99999999-0000-0000-0000-000000000000', 'live') $$,
  'P0001', NULL, 'a missing cohort raises rather than silently doing nothing');
RESET ROLE;

-- 12. Each successful set wrote a class_audit row (owner set + admin set = 2).
SELECT is(
  (SELECT count(*)::int FROM public.class_audit
    WHERE entity_type = 'cohort'
      AND entity_id = '55555555-0000-0000-0000-000000000000'
      AND action = 'set_registration_status'),
  2, 'each registration-status change is recorded in class_audit');

-- ── Registration-open invariant (ADR 20261214, publish-DECOUPLED): register_now/live only on a
--    non-terminal (not archived/cancelled) + future cohort. Publish status is NOT a gate. ──
-- 13. register_now on a DRAFT, future cohort SUCCEEDS now — the unstick (publish no longer gates it).
--     This is the exact case that was reported broken (January 2027 could not be opened).
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claims" = '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}';
SELECT lives_ok(
  $$ SELECT public.set_cohort_registration_status('66666666-0000-0000-0000-000000000000', 'register_now') $$,
  'register_now IS now allowed on a DRAFT, future-dated cohort (publish is no longer a gate)');
RESET ROLE;

-- 14. …and it actually changed to register_now.
SELECT is(
  (SELECT registration_status::text FROM public.cohorts WHERE id = '66666666-0000-0000-0000-000000000000'),
  'register_now', 'the draft cohort was actually opened');

-- 15. register_now on a PUBLISHED-but-ENDED cohort is still rejected (past end_date fails the invariant).
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claims" = '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}';
SELECT throws_ok(
  $$ SELECT public.set_cohort_registration_status('77777777-0000-0000-0000-000000000000', 'register_now') $$,
  '23514', NULL, 'cannot open registration on a cohort whose end_date has passed (ended = hidden)');
RESET ROLE;

-- 16. register_now on a CANCELLED (terminal), future cohort is rejected — terminal cohorts are hidden
--     from the public gateways, so opening one would be a false "open" (the guard still covers it).
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claims" = '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}';
SELECT throws_ok(
  $$ SELECT public.set_cohort_registration_status('88888888-0000-0000-0000-000000000000', 'register_now') $$,
  '23514', NULL, 'cannot open registration on a cancelled cohort (terminal = hidden)');
RESET ROLE;

-- 17. register_now on a published + future cohort SUCCEEDS — the valid open case (still allowed).
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claims" = '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}';
SELECT lives_ok(
  $$ SELECT public.set_cohort_registration_status('55555555-0000-0000-0000-000000000000', 'register_now') $$,
  'register_now IS allowed on a published, future-dated cohort (the valid open case)');
RESET ROLE;

-- 18. The guard covers BOTH open states: 'live' on a DRAFT, future cohort is ALSO allowed now.
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claims" = '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}';
SELECT lives_ok(
  $$ SELECT public.set_cohort_registration_status('66666666-0000-0000-0000-000000000000', 'live') $$,
  'LIVE is allowed on a draft, future cohort too (the guard covers both open states symmetrically)');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
