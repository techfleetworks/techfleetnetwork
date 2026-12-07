-- ============================================================
-- Auth activity log — the dedicated event store for the auth rebuild (Feature 1.14)
-- ============================================================
-- D-65 (refined by ADR 20261108-auth-activity-log): every auth event, on every screen and for
-- every outcome, is emitted with a system-vs-person cause tag and one request id that threads
-- client -> edge -> db. D-65's original wording said "the existing activity log / ops_events";
-- this migration realizes the OWNER-DECIDED refinement (2026-12-07): a DEDICATED, operational
-- `auth_activity_log` table (90-day retention), separate from the tamper-evident `audit_log`
-- (security events) and from `ops_events` (generic ops). A dedicated table in the same database is
-- NOT the standalone logging/observability service D-65 still puts out of scope.
--
-- Expand-only (ADR-0026): this migration only ADDS a new table, its indexes, a new prune function,
-- a retention cron, and ONE new branch (the auth_activity_log sink) in the existing record_event()
-- (same 7-arg signature — additive, not a contract). The inherited audit_log branch is left UNCHANGED
-- here; fixing its silent drop is a separate concern in 20261207120100 (one concern per migration).
-- Safe to apply before the rebuild code ships and safe to leave
-- applied if that code rolls back (the table is written only by record_event, which is inert until
-- the rebuild flows call it). No secrets, no raw PII: emails are hashed server-side via the existing
-- public._login_hash (salted SHA-256); the raw email is stripped from the stored payload.

-- 1) Table ----------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.auth_activity_log (
  id            BIGSERIAL PRIMARY KEY,
  occurred_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  event_day     DATE NOT NULL DEFAULT (now() AT TIME ZONE 'utc')::date,
  -- The ONE cross-layer correlation id (client x-trace-id -> edge -> here). Joins an operation's
  -- rows across every layer. Free-text, bounded.
  request_id    TEXT,
  -- Where in auth this happened and how it moved.
  flow          TEXT,          -- sign_in | sign_up | password_reset_request | ... (rebuild flow name)
  step          TEXT,          -- the step within the flow
  from_state    TEXT,          -- state-machine transition (nullable)
  to_state      TEXT,
  event         TEXT,          -- the event kind that drove the transition
  outcome       TEXT NOT NULL DEFAULT 'start'
                  CHECK (outcome IN ('start','success','failure')),
  -- One reason code from the closed list (Feature 1.9), on failures; its cause tag; and the raw
  -- upstream (GoTrue/Supabase) code the failure came from, so we never again scrape GoTrue's logs.
  reason_code   TEXT,
  cause         TEXT CHECK (cause IS NULL OR cause IN ('system','person','external')),
  upstream_code TEXT,
  actor_id      UUID,
  -- PII is hashed server-side; the raw email is NEVER stored. email_domain is kept for aggregates.
  email_hash    TEXT,
  email_domain  TEXT,
  severity      TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info','warn','error')),
  -- 90-day operational retention (D-7 / D-65; enforced by the prune cron below).
  expires_at    TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '90 days'),
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- Indexes (a new-table index is expand-safe; the expand/contract linter exempts same-migration tables).
CREATE INDEX IF NOT EXISTS auth_activity_log_occurred_idx ON public.auth_activity_log (occurred_at DESC);
CREATE INDEX IF NOT EXISTS auth_activity_log_request_idx  ON public.auth_activity_log (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS auth_activity_log_flow_idx     ON public.auth_activity_log (flow, occurred_at DESC);
CREATE INDEX IF NOT EXISTS auth_activity_log_outcome_idx  ON public.auth_activity_log (outcome, occurred_at DESC);
CREATE INDEX IF NOT EXISTS auth_activity_log_expires_idx  ON public.auth_activity_log (expires_at);

ALTER TABLE public.auth_activity_log ENABLE ROW LEVEL SECURITY;

-- Admin-only read (mirrors login_attempts / ops_events).
DROP POLICY IF EXISTS auth_activity_log_admin_select ON public.auth_activity_log;
CREATE POLICY auth_activity_log_admin_select
  ON public.auth_activity_log
  FOR SELECT
  TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::app_role));

-- No direct writes from clients; the ONLY write path is the SECURITY DEFINER record_event() sink.
REVOKE INSERT, UPDATE, DELETE ON public.auth_activity_log FROM anon, authenticated;
GRANT ALL ON public.auth_activity_log TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.auth_activity_log_id_seq TO service_role;

-- 2) record_event(): add the auth_activity_log sink (additive — same 7-arg signature) ------------
-- The rich auth fields ride in p_payload so there is still ONE generic write path (no new RPC, no
-- direct inserts — satisfies the no-direct-insert arch rule). The branch promotes the known keys to
-- columns, hashes the email server-side, and STRIPS the raw email from the stored payload.
CREATE OR REPLACE FUNCTION public.record_event(
  p_sink     TEXT,
  p_kind     TEXT,
  p_actor    UUID DEFAULT NULL,
  p_payload  JSONB DEFAULT '{}'::jsonb,
  p_severity TEXT DEFAULT 'info',
  p_ref_table TEXT DEFAULT NULL,
  p_ref_id    TEXT DEFAULT NULL
) RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id BIGINT;
  v_email TEXT;
  v_outcome TEXT;
BEGIN
  IF p_sink NOT IN ('audit_log','ops_events','ops_metrics','auth_activity_log') THEN
    RAISE EXCEPTION 'record_event: invalid sink %', p_sink;
  END IF;
  IF p_severity NOT IN ('info','warn','error') THEN
    p_severity := 'info';
  END IF;

  IF p_sink = 'ops_events' THEN
    INSERT INTO public.ops_events (kind, severity, actor_id, ref_table, ref_id, payload)
    VALUES (p_kind, p_severity, p_actor, p_ref_table, p_ref_id, COALESCE(p_payload,'{}'::jsonb))
    RETURNING id INTO v_id;
    RETURN v_id;

  ELSIF p_sink = 'ops_metrics' THEN
    INSERT INTO public.ops_metrics (metric_day, metric_key, metric_value, metadata)
    VALUES ((now() AT TIME ZONE 'utc')::date, p_kind,
            COALESCE((p_payload->>'value')::numeric, 1),
            p_payload - 'value')
    ON CONFLICT (metric_day, metric_key)
    DO UPDATE SET metric_value = ops_metrics.metric_value + EXCLUDED.metric_value,
                  updated_at = now();
    RETURN 0;

  ELSIF p_sink = 'auth_activity_log' THEN
    -- Clamp outcome to the allowed set so a bad value can never raise a CHECK violation into the
    -- caller (this is a best-effort operational sink; a dropped detail must not break an auth flow).
    v_outcome := COALESCE(NULLIF(p_payload->>'outcome',''), 'start');
    IF v_outcome NOT IN ('start','success','failure') THEN v_outcome := 'failure'; END IF;
    -- Normalize the email ONCE (lower + trim) so the hash and the domain derive from the same
    -- canonical value. _login_hash normalizes internally; the domain split must too, or a padded
    -- or mixed-case address would store a mismatched 'example.com ' domain.
    v_email := NULLIF(lower(trim(COALESCE(p_payload->>'email',''))), '');
    INSERT INTO public.auth_activity_log (
      request_id, flow, step, from_state, to_state, event, outcome,
      reason_code, cause, upstream_code, actor_id, email_hash, email_domain,
      severity, payload
    ) VALUES (
      NULLIF(left(COALESCE(p_payload->>'request_id',''), 64), ''),
      NULLIF(left(COALESCE(p_payload->>'flow',''), 64), ''),
      NULLIF(left(COALESCE(p_payload->>'step',''), 64), ''),
      NULLIF(left(COALESCE(p_payload->>'from_state',''), 64), ''),
      NULLIF(left(COALESCE(p_payload->>'to_state',''), 64), ''),
      p_kind,
      v_outcome,
      NULLIF(left(COALESCE(p_payload->>'reason_code',''), 64), ''),
      -- Clamp cause like outcome: an off-list value stores NULL rather than raising the CHECK into a
      -- caller (best-effort sink — a dropped detail must not break an auth flow).
      CASE WHEN p_payload->>'cause' IN ('system','person','external')
           THEN p_payload->>'cause' END,
      NULLIF(left(COALESCE(p_payload->>'upstream_code',''), 128), ''),
      p_actor,
      public._login_hash(v_email),
      CASE WHEN position('@' IN COALESCE(v_email,'')) > 0
           THEN NULLIF(left(lower(split_part(v_email, '@', 2)), 253), '') END,
      p_severity,
      -- Strip raw PII + the promoted correlation keys from the stored bag; never persist a raw email.
      (COALESCE(p_payload,'{}'::jsonb) - 'email' - 'request_id')
    )
    RETURNING id INTO v_id;
    RETURN v_id;

  ELSE
    -- audit_log: unchanged here (this migration's ONE concern is the auth_activity_log sink). The
    -- inherited branch below still delegates to the (never-created) append_audit_log_entry and NOPs
    -- on undefined_function. Fixing that silent drop is a SEPARATE concern, in the next migration
    -- 20261207120100_record_event_audit_log_no_silent_drop.sql (one concern per migration — see
    -- supabase/migrations/CLAUDE.md), so each change is independently applicable and revertible.
    BEGIN
      PERFORM public.append_audit_log_entry(p_kind, p_actor, p_payload, p_severity);
    EXCEPTION WHEN undefined_function THEN
      NULL;
    END;
    RETURN 0;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.record_event(TEXT,TEXT,UUID,JSONB,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_event(TEXT,TEXT,UUID,JSONB,TEXT,TEXT,TEXT) TO service_role;

-- 3) Retention: prune rows past expires_at (90 days). Callable by the cron below. -----------------
CREATE OR REPLACE FUNCTION public.prune_auth_activity_log()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_deleted INT;
BEGIN
  DELETE FROM public.auth_activity_log WHERE expires_at < now();
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.prune_auth_activity_log() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_auth_activity_log() TO service_role;

-- 4) Schedule the daily purge (guarded — pg_cron may be absent in some environments). -------------
-- NOTE: cron jobs are NOT verified by check-db-schema-present (deferred), so after `db push` this
-- job must be reconciled manually in prod: SELECT jobname FROM cron.job;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule(
      'prune_auth_activity_log_daily',
      '35 3 * * *',
      $cron$ SELECT public.prune_auth_activity_log(); $cron$
    );
  ELSE
    RAISE NOTICE 'pg_cron not installed; skipping prune_auth_activity_log_daily schedule';
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'could not schedule prune_auth_activity_log_daily: %', SQLERRM;
END;
$$;
