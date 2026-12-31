-- ============================================================
-- Auth session store — the device-bound opaque session reference (PR 05a)
-- ============================================================
-- ADR 20261211-auth-rebuild-session-store (realizing ADR 20261118-auth-data-access-bff-dpop, D-43).
-- The browser holds no token: only an opaque reference in a __Host- HttpOnly cookie and a non-extractable
-- device key. The auth/BFF service owns these two tables; identity reaches the DB from the SERVER, so the
-- existing RLS rules keep working unchanged. This migration adds NOTHING to any existing user table
-- (TR-15: no change to users / ids / RLS of existing tables).
--
-- Expand-only (ADR-0026), idempotent, one concern: ADD two new tables, their indexes, a prune function,
-- and a retention cron. Safe to apply before the rebuild code ships (nothing reads these until the
-- auth-session edge function is called, and that is inert behind the auth_session cutover flag, OFF). Safe
-- to leave applied if that code rolls back (no existing path touches these tables). No secrets at rest:
-- the reference secret is stored only as a SHA-256 hash; the raw secret lives only in the member's cookie.
--
-- GRANTS (SPK-3 posture, ADR 20261209): service_role only. anon / authenticated / PUBLIC get NOTHING — no
-- client ever reads session rows (admin session management is a future SECURITY DEFINER RPC, not a SELECT).
-- The narrow Postgres role (D-4) is granted at provisioning time; until it exists the server uses
-- service_role, exactly as the other auth tables do.

-- 1) auth_sessions ---------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.auth_sessions (
  -- The non-secret half of the opaque reference (cookie carries "lookup_id.secret"). Random, unguessable.
  lookup_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- SHA-256 (hex) of the 128-bit CSPRNG secret. The raw secret is NEVER stored (verifier split, OWASP
  -- Session Management control 4): a read of this table cannot replay a session. The constant-time compare
  -- of this hash against the presented secret's hash happens server-side in the edge adapter.
  secret_sha256       TEXT NOT NULL CHECK (char_length(secret_sha256) = 64),
  -- The bound DPoP device-key thumbprint (RFC 9449 jkt, base64url SHA-256 of the public JWK). A request
  -- whose proof key thumbprint != this is refused (threat T1, the bound-key check).
  bound_jkt           TEXT NOT NULL CHECK (char_length(bound_jkt) BETWEEN 1 AND 128),
  user_id             UUID NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  -- Which bounds apply (TTLs are computed in the service from the auth-settings registry, D-72, and the
  -- resulting instants stored here — this table never re-declares a timeout duration, ADR-0049).
  audience            TEXT NOT NULL CHECK (audience IN ('member','admin')),
  device_label        TEXT CHECK (device_label IS NULL OR char_length(device_label) <= 200),
  issued_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Idle deadline: advanced on activity by the server; a verify after this instant is expired (not revoked).
  idle_expires_at     TIMESTAMPTZ NOT NULL,
  -- Absolute backstop from issue; never advanced. Bounds an abandoned/hijacked session.
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  -- Positive revocation (ADR 20261106): only a non-null value here signs the member out. A transient
  -- inability to read this row is "cannot verify", never "revoked".
  revoked_at          TIMESTAMPTZ,
  revoked_reason      TEXT CHECK (revoked_reason IS NULL OR char_length(revoked_reason) <= 64),
  CONSTRAINT auth_sessions_absolute_after_idle CHECK (absolute_expires_at >= idle_expires_at)
);

-- Indexes (new-table indexes are expand-safe; the expand/contract linter exempts same-migration tables).
CREATE INDEX IF NOT EXISTS auth_sessions_user_idx    ON public.auth_sessions (user_id);
CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx  ON public.auth_sessions (absolute_expires_at);
CREATE INDEX IF NOT EXISTS auth_sessions_active_idx  ON public.auth_sessions (user_id)
  WHERE revoked_at IS NULL;

ALTER TABLE public.auth_sessions ENABLE ROW LEVEL SECURITY;
-- No RLS policy for anon/authenticated: with RLS enabled and no permissive policy, every non-service role
-- is denied by default. Session rows are reached ONLY by the server (service_role / the D-4 narrow role).
REVOKE ALL ON public.auth_sessions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.auth_sessions TO service_role;

-- 2) auth_dpop_jti — the DPoP proof replay cache (RFC 9449) ----------------------------------------
-- A proof's jti is recorded here on first acceptance; a second request with the same jti inside its
-- max-age window is a replay and is refused (threat: dpop_replay). Rows expire at dpop_proof_max_age.
CREATE TABLE IF NOT EXISTS public.auth_dpop_jti (
  jti        TEXT PRIMARY KEY CHECK (char_length(jti) BETWEEN 1 AND 128),
  seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_dpop_jti_expiry_idx ON public.auth_dpop_jti (expires_at);

ALTER TABLE public.auth_dpop_jti ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.auth_dpop_jti FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.auth_dpop_jti TO service_role;

-- 3) Retention: prune expired sessions and replay-cache rows ---------------------------------------
-- Absolute-expired or long-revoked sessions, and expired jti rows, are removed. Best-effort operational
-- cleanup; the server already treats an expired session as not-active regardless of this prune.
CREATE OR REPLACE FUNCTION public.prune_auth_sessions()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_deleted INT; v_jti INT;
BEGIN
  DELETE FROM public.auth_sessions
    WHERE absolute_expires_at < now()
       OR (revoked_at IS NOT NULL AND revoked_at < now() - interval '30 days');
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  DELETE FROM public.auth_dpop_jti WHERE expires_at < now();
  GET DIAGNOSTICS v_jti = ROW_COUNT;
  RETURN v_deleted + v_jti;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.prune_auth_sessions() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_auth_sessions() TO service_role;

-- 4) Schedule the cleanup (guarded — pg_cron may be absent in some environments). ------------------
-- NOTE: cron jobs are NOT verified by check-db-schema-present; after `db push` reconcile in prod:
-- SELECT jobname FROM cron.job;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule(
      'prune_auth_sessions_hourly',
      '15 * * * *',
      $cron$ SELECT public.prune_auth_sessions(); $cron$
    );
  ELSE
    RAISE NOTICE 'pg_cron not installed; skipping prune_auth_sessions_hourly schedule';
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'could not schedule prune_auth_sessions_hourly: %', SQLERRM;
END;
$$;
