-- ============================================================
-- record_event: stop silently dropping audit_log writes (Feature 1.14 / TR-6 / TR-9)
-- ============================================================
-- ONE concern (supabase/migrations/CLAUDE.md): the record_event `audit_log` branch has always
-- delegated to public.append_audit_log_entry(...) and swallowed `undefined_function` to NULL — but
-- that function was NEVER created, so EVERY audit_log write silently no-op'd. Nothing routes to the
-- audit_log sink today (the only references are comments + the break-glass migration, which uses
-- ops_events), so this is a latent, not live, drop; the auth rebuild's security events (admin login,
-- lockout, role/credential change) WILL route here, so the drop is fixed before they do.
--
-- Fix: route to the REAL append-only writer public.write_audit_log, whose INSERT fires the hash-chain
-- + PII-encryption triggers. A failed write now RAISES to the caller — it is NOT swallowed (TR-6).
--
-- Expand-only (ADR-0026): CREATE OR REPLACE with the SAME 7-arg signature (additive behavior change,
-- not a signature/contract change). Independently applicable and forward-revertible on its own: a
-- later migration can restore the prior branch without touching auth_activity_log (20261207120000).
--
-- CONTRACT a caller of the audit_log sink must meet (enforced by write_audit_log, not here):
--   • p_kind must match ^[a-z][a-z0-9_:-]{2,80}$ (no dots/spaces) — it is the audit event_type;
--   • p_ref_table must match ^[a-z][a-z0-9_]{1,80}$ (defaults to 'auth');
--   • the caller must be service_role (write_audit_log raises 'Unauthorized' otherwise);
--   • changed_fields ride in p_payload.changed_fields (string[]); the reason in p_payload.reason.
-- A violation RAISES (reported, by design) rather than silently dropping.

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
      -- Clamp cause like outcome: an off-list value stores NULL rather than raising the CHECK.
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
    -- audit_log (tamper-evident security events, TR-9). Route to the REAL append-only writer
    -- public.write_audit_log; its INSERT fires the hash-chain + PII-encryption triggers. A failed
    -- write RAISES to the caller — it is NOT swallowed (TR-6 no-silent-drop). This replaces the prior
    -- dead branch that PERFORMed the never-created public.append_audit_log_entry. See the contract note
    -- at the top of this file (kind regex, ref_table regex, service-role-only).
    --   who = p_actor, what = p_kind, which = p_ref_id, when = now() (table default),
    --   why = p_payload.reason; changed_fields = p_payload.changed_fields.
    PERFORM public.write_audit_log(
      p_kind,                                   -- event_type (the security action)
      COALESCE(p_ref_table, 'auth'),            -- table_name (the area)
      COALESCE(p_ref_id, ''),                   -- record_id (the affected member)
      p_actor,                                  -- user_id (who performed it; NULL for service-role)
      CASE
        WHEN p_payload ? 'changed_fields'
          THEN ARRAY(SELECT jsonb_array_elements_text(p_payload -> 'changed_fields'))
        ELSE ARRAY[]::text[]
      END,
      NULLIF(p_payload ->> 'reason', '')        -- why (error_message / reason)
    );
    RETURN 0;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.record_event(TEXT,TEXT,UUID,JSONB,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_event(TEXT,TEXT,UUID,JSONB,TEXT,TEXT,TEXT) TO service_role;
