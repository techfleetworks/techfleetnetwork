-- Decouple a cohort's PUBLIC visibility (and the register-open invariant) from its PUBLISH status.
--
-- Background: 20261125150000 + 20261126090000 made the register-OPEN states (register_now/live)
-- reachable only on a cohort that is `published` AND not ended, because the public gateways then
-- filtered cohorts to `status='published' AND end_date>=today`. 20261126091000 made cohorts
-- born-published and removed the per-cohort publish button (ADR 20261126). That left PRE-existing
-- cohorts stuck at `status='draft'` with NO way to publish from the UI — so they could never be set
-- to Register Now, and never show publicly. The publish axis had become a dead gate that only trapped
-- old rows (reported: the January 2027 cohort could not be opened).
--
-- Decision (owner: mdenner, 2026-12-14 — ADR 20261214-cohort-registration-decouple-publish):
-- a cohort's PUBLIC visibility is driven by `registration_status` alone. The publish `status` column
-- stays (it still scopes owner table-edit RLS), but it NO LONGER gates whether a cohort is publicly
-- visible or can be opened for registration. The single public-visibility predicate becomes:
--   "publicly relevant" := status NOT IN ('archived','cancelled')  -- not terminal
--                          AND end_date >= current_date            -- not ended
-- The gateways filter on exactly this predicate (dropping the `status='published'` filter), and the
-- register-open invariant rejects register_now/live on a cohort that fails it — so a stored "open" can
-- still never land on a cohort the gateways would hide (the false-negative stays structurally
-- impossible), but PUBLISH is no longer part of that predicate. draft/pending_review/published cohorts
-- are all publicly relevant; archived/cancelled/ended ones are not.
--
-- This migration updates the RPC copy of the guard (the friendly-error front door). The table trigger
-- (the real floor for every writer) is updated in the sibling migration 20261214120100.
--
-- Expand-only (ADR-0026): CREATE OR REPLACE of the existing SECURITY DEFINER function, same signature;
-- it only RELAXES the guard (allows more writes than before), so it is safe to apply before the edge
-- gateways that drop the publish filter ship, and safe to leave applied if they roll back (the old
-- gateway keeps filtering to published, merely hiding a newly-openable draft cohort until it deploys —
-- a transient visibility lag, never a break). Forward-only, applied via the migration workflow.

CREATE OR REPLACE FUNCTION public.set_cohort_registration_status(
  p_cohort_id uuid,
  p_status public.cohort_registration_status
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
  v_class uuid;
  v_old public.cohort_registration_status;
  v_publish_status public.cohort_status;
  v_end_date date;
BEGIN
  SELECT c.owner_user_id, co.class_id, co.registration_status, co.status, co.end_date
    INTO v_owner, v_class, v_old, v_publish_status, v_end_date
    FROM public.cohorts co
    JOIN public.classes c ON c.id = co.class_id
   WHERE co.id = p_cohort_id;

  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'cohort not found';
  END IF;

  IF NOT (v_owner = auth.uid() OR public.has_role(auth.uid(), 'admin')) THEN
    RAISE EXCEPTION 'not authorized to set this cohort''s registration status';
  END IF;

  -- The invariant (publish-decoupled): the register-OPEN states are reachable ONLY on a cohort that
  -- would actually be publicly visible as open — NOT terminal (archived/cancelled) AND not ended. This
  -- is what keeps a public false negative ("I opened enrollment but it shows not open") structurally
  -- impossible: the open state cannot be stored on a cohort the gateways would filter out. Publish
  -- status is deliberately NOT part of this predicate anymore (ADR 20261214). 'coming_soon'/'finished'
  -- are unaffected (settable at any status).
  IF p_status IN ('register_now', 'live')
     AND NOT (v_publish_status NOT IN ('archived', 'cancelled') AND v_end_date >= current_date) THEN
    RAISE EXCEPTION
      'cannot set registration status to % on cohort %: it must be an active (not archived/cancelled) cohort with a future end date (publish status is %, end date is %)',
      p_status, p_cohort_id, v_publish_status, v_end_date
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE public.cohorts
     SET registration_status = p_status,
         updated_at = now()
   WHERE id = p_cohort_id;

  INSERT INTO public.class_audit(
    entity_type, entity_id, class_id, actor_user_id, action, from_status, to_status, reason
  )
  VALUES (
    'cohort', p_cohort_id, v_class, auth.uid(), 'set_registration_status', v_old::text, p_status::text, NULL
  );
END$$;

-- Grants unchanged by CREATE OR REPLACE, re-asserted for clarity: authenticated only, owner-or-admin
-- gate inside. Never anon.
REVOKE ALL ON FUNCTION public.set_cohort_registration_status(uuid, public.cohort_registration_status) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_cohort_registration_status(uuid, public.cohort_registration_status) TO authenticated;
