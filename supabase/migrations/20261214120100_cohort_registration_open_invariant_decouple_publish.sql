-- Decouple the register-open invariant (table floor) from PUBLISH status — sibling to 20261214120000.
--
-- 20261126090000 enforced "register_now/live only on published + future" inside cohorts_validate (the
-- BEFORE INSERT OR UPDATE floor every writer passes). ADR 20261214 removes PUBLISH from the public
-- visibility predicate: a cohort is publicly relevant when it is NOT terminal (archived/cancelled) AND
-- not ended — publish status no longer matters. This re-asserts the SAME trigger with ONLY that one
-- guard relaxed; every other check (end_date>=start_date, https registration_url, the status-transition
-- whitelist, the born-published published_at auto-set, updated_at) is preserved byte-for-byte.
--
-- Why the floor still makes the false "open" impossible: the gateways now filter cohorts to the same
-- predicate (not terminal + not ended), so rejecting register_now/live on a cohort that fails it keeps
-- a stored "open" from ever landing on a row the public would hide. We dropped the publish half of the
-- predicate on BOTH sides together, so read and write still mirror exactly.
--
-- Expand-only (ADR-0026): CREATE OR REPLACE of the trigger FUNCTION, same signature; it only RELAXES
-- the guard. Safe to apply before the gateway change ships (it allows more, breaks nothing), and safe
-- to leave if that rolls back. Forward-only, idempotent (CREATE OR REPLACE), applied via the workflow.

CREATE OR REPLACE FUNCTION public.cohorts_validate()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.end_date < NEW.start_date THEN
    RAISE EXCEPTION 'cohort end_date must be on or after start_date';
  END IF;
  IF NEW.registration_url IS NOT NULL AND NEW.registration_url NOT LIKE 'https://%' THEN
    RAISE EXCEPTION 'cohort registration_url must be https';
  END IF;

  -- Status-transition whitelist. draft->published is allowed: in the born-published model
  -- (ADR 20261126) publishing a cohort directly is the normal path, so the legacy two-step
  -- draft->pending_review->published is no longer required (the class owns approval, not the cohort).
  IF TG_OP = 'UPDATE' AND OLD.status <> NEW.status THEN
    IF NOT (
      (OLD.status = 'draft'          AND NEW.status IN ('pending_review','published','archived','cancelled'))
      OR (OLD.status = 'pending_review' AND NEW.status IN ('draft','published','archived','cancelled'))
      OR (OLD.status = 'published'   AND NEW.status IN ('archived','cancelled'))
      OR (OLD.status = 'archived'    AND NEW.status IN ('draft'))
      OR (OLD.status = 'cancelled'   AND NEW.status IN ('draft'))
    ) THEN
      RAISE EXCEPTION 'Invalid cohort status transition: % -> %', OLD.status, NEW.status;
    END IF;
  END IF;

  -- The registration-open invariant (publish-DECOUPLED, ADR 20261214), enforced at the table for every
  -- writer. You cannot ESTABLISH an OPEN registration (register_now/live) on a cohort that would not be
  -- publicly visible as open — i.e. a terminal (archived/cancelled) OR ended cohort. Publish status is
  -- deliberately NOT part of this predicate anymore: a draft/pending_review cohort under a published
  -- class is publicly visible, so it can be opened. This keeps the public false negative ("enrollment
  -- opened but shows not open") and its mirror false positive structurally impossible to STORE, from any
  -- write path (RPC, raw UPDATE, future code). coming_soon / finished are unaffected.
  --
  -- Guarded to the write that *opens* registration — an INSERT with an open status, or an UPDATE that
  -- CHANGES registration_status to an open value — NOT every write. A cohort validly opened whose
  -- end_date later passes, or which is later archived, is already hidden by the gateway's own filter, so
  -- it reads closed, never a false open; re-checking it on an unrelated edit would wrongly LOCK the row
  -- (a value true when written is not a false store — ADR 20261126, honest limit #1). So we gate only
  -- the transition INTO open.
  IF NEW.registration_status IN ('register_now', 'live')
     AND NOT (NEW.status NOT IN ('archived', 'cancelled') AND NEW.end_date >= current_date)
     AND (TG_OP = 'INSERT'
          OR (TG_OP = 'UPDATE' AND NEW.registration_status IS DISTINCT FROM OLD.registration_status)) THEN
    RAISE EXCEPTION
      'cannot set registration status to % on cohort %: it must be an active (not archived/cancelled) cohort with a future end date (publish status is %, end date is %)',
      NEW.registration_status, NEW.id, NEW.status, NEW.end_date
      USING ERRCODE = 'check_violation';
  END IF;

  -- Record when a cohort goes live, so born-published cohorts carry published_at like RPC-published ones.
  IF NEW.status = 'published' AND NEW.published_at IS NULL THEN
    NEW.published_at := now();
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END$$;

-- Trigger binding is unchanged (BEFORE INSERT OR UPDATE); re-assert idempotently.
DROP TRIGGER IF EXISTS trg_cohorts_validate ON public.cohorts;
CREATE TRIGGER trg_cohorts_validate
BEFORE INSERT OR UPDATE ON public.cohorts
FOR EACH ROW EXECUTE FUNCTION public.cohorts_validate();
