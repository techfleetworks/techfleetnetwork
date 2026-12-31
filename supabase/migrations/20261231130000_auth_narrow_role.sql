-- ============================================================
-- Auth service narrow Postgres role (D-4 · spike S-secrets / blocker B3) — PR 05 provisioning slice
-- ============================================================
-- ADR 20261214-auth-rebuild-narrow-postgres-role, realizing D-4 of ADR 20261118-auth-data-access-bff-dpop.
--
-- WHY. The auth/BFF service reaches Postgres from the SERVER (ADR 20261118, Full BFF). Until now that server
-- uses service_role — a full-access key, a skeleton key: one server bug could read or write EVERY table.
-- D-4 adds a narrow, scoped role (auth_svc) for the auth service's own writes — the session store and the
-- DPoP replay cache — and writes the audit log only through the record_event() seam. auth_svc is
-- STRUCTURALLY unable to touch any other table: it holds no other grant, is a member of no role, and
-- inherits nothing, so "no grant" = denied. This is defense in depth behind "a valid proof is not
-- permission" (ADR 20261118, Identity-Propagation control 4): even a proven, authorized request routed
-- through this role cannot exceed these grants.
--
-- SPIKE S-secrets (blocker B3) — exit criteria proven HERE at the DB (the owning layer, ADR-0024):
--   • a scoped write (an auth_sessions row) succeeds as auth_svc;
--   • every out-of-scope table (public.profiles, public.user_roles, auth.users, a direct auth_activity_log
--     write) is DENIED to auth_svc.
--   supabase/tests/auth_narrow_role_test.sql makes these OBSERVED and re-runnable in CI (the db-test job).
--   Exit criterion #1 (connect THROUGH THE SUPAVISOR POOLER + performance + connection limits) is observed
--   at DEPLOY time by the owner, once the role's LOGIN/password and the AUTH_SVC_DB_URL pooler secret are
--   set out of band. The runbook is in the ADR. This migration sets NO password: secrets never live in git.
--
-- POSTURE. Expand-only (ADR-0026), idempotent, one concern: ADD one role and its least-privilege grants.
-- Safe to apply BEFORE the rebuild code ships — nothing authenticates as auth_svc until 05b-ii wires the
-- pooler client, which is inert behind the cutover flag (OFF). Safe to leave applied if that code rolls
-- back: with no LOGIN/password the role cannot connect, and grants are inert without a session. No existing
-- path uses auth_svc, so this changes nothing that runs today.

-- 1) The narrow role. CREATE ROLE has no IF NOT EXISTS, so guard it, then re-assert NOINHERIT so the posture
--    holds even if the role was created out of band first (LOGIN/password stay owner-set, never here). -----
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth_svc') THEN
    -- NOLOGIN: cannot connect until the owner sets LOGIN + a password out of band (runbook).
    -- NOINHERIT: never borrows privileges from a role membership (it has none) — defense in depth.
    CREATE ROLE auth_svc NOLOGIN NOINHERIT;
  END IF;
END
$$;

ALTER ROLE auth_svc NOINHERIT;

-- 2) Least-privilege grants — ONLY the auth/BFF service's own tables. ------------------------------------
GRANT USAGE ON SCHEMA public TO auth_svc;

-- Session store: the server issues, verifies, re-binds, and revokes device-bound sessions.
-- (auth_sessions.user_id REFERENCES auth.users — the FK check runs as the constraint owner, so auth_svc
--  needs NO privilege on auth.users to insert a session; the suite proves it still cannot read auth.users.)
GRANT SELECT, INSERT, UPDATE, DELETE ON public.auth_sessions TO auth_svc;

-- DPoP proof replay cache: a jti is recorded on first acceptance and pruned on expiry (no UPDATE — a used
-- jti is never mutated, only inserted then deleted). Withholding UPDATE is deliberate least privilege.
GRANT SELECT, INSERT, DELETE ON public.auth_dpop_jti TO auth_svc;

-- Auth activity log: written ONLY through the SECURITY DEFINER record_event() seam (D-65, ADR 20261207),
-- never a direct table INSERT. auth_svc gets EXECUTE on that function, so it writes through the validated
-- seam under the definer's privileges and cannot forge rows directly. The seam routes to a FIXED sink
-- allowlist (audit_log / auth_activity_log / ops_events / ops_metrics — the hash-chained audit_log sink
-- additionally enforces its own service-role check); it cannot reach user-data tables or run arbitrary SQL,
-- so this EXECUTE is bounded to those operational event sinks — broader than the log alone, but still inside
-- the auth service's own telemetry remit.
GRANT EXECUTE ON FUNCTION public.record_event(TEXT, TEXT, UUID, JSONB, TEXT, TEXT, TEXT) TO auth_svc;

-- 2b) Make the grants EFFECTIVE under RLS. auth_sessions and auth_dpop_jti have RLS enabled with NO client
--     policy (server-only tables, ADR 20261211). Under RLS a table GRANT is necessary but NOT sufficient:
--     with no applicable policy every command is filtered to zero rows and INSERT is rejected (42501).
--     service_role reaches these rows via its platform BYPASSRLS attribute — which a user migration CANNOT
--     grant (BYPASSRLS is superuser-only to set, and the migration role is not a superuser). So the narrow
--     role gets an explicit permissive policy scoped TO auth_svc on each table: least privilege, auditable,
--     and provable at the DB (ADR-0024). This opens NO client path — the policy names only auth_svc, a
--     direct-pooler SERVER role, never a PostgREST role, so anon/authenticated still cannot read a session.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public' AND tablename = 'auth_sessions'
                   AND policyname = 'auth_sessions_svc_all') THEN
    CREATE POLICY auth_sessions_svc_all ON public.auth_sessions
      TO auth_svc USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public' AND tablename = 'auth_dpop_jti'
                   AND policyname = 'auth_dpop_jti_svc_all') THEN
    CREATE POLICY auth_dpop_jti_svc_all ON public.auth_dpop_jti
      TO auth_svc USING (true) WITH CHECK (true);
  END IF;
END
$$;

-- 3) Everything else is denied BY CONSTRUCTION. auth_svc holds no other grant, is a member of no role, and
--    inherits nothing — so there is nothing to REVOKE. The pgTAP suite proves the out-of-scope denial, so a
--    future grant that widened this role would turn that suite red.
