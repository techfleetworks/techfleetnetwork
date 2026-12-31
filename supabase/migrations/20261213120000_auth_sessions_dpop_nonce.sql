-- ============================================================
-- Auth session store — server-issued DPoP nonce state (PR 05a-ii)
-- ============================================================
-- ADR 20261213-auth-rebuild-session-endpoint (realizing 20261211 / 20261118, RFC 9449 §8 server nonce).
--
-- Data ownership: the DPoP nonce is 1:1 per-session state, so it lives on the OWNING auth_sessions row,
-- written only by the server (service_role / the D-4 narrow role), rotated atomically with the session read
-- on each verify. A separate table would split 1:1 state for no benefit; a stateless HMAC nonce would change
-- the shipped domain contract (validateDpopClaims uses an exact-match expectedNonce). The owner confirmed
-- this approach (2026-12-13).
--
-- Expand-only (ADR-0026): two NULLABLE columns, no backfill. An existing row with a null last_nonce simply
-- has "no current nonce", so the verify path requires a fresh nonce handshake (dpop_nonce_required) — the
-- safe default. No change to any existing user table (TR-15). auth_sessions keeps the base migration's RLS
-- deny-all and its service_role-only table grant (which automatically covers new columns — unlike the
-- column-scoped projects table). Safe to apply before the endpoint ships and safe to leave applied if it
-- rolls back: nothing reads these columns until the auth-session edge function runs, and that is inert
-- behind the auth_session cutover flag (OFF).

ALTER TABLE public.auth_sessions
  ADD COLUMN IF NOT EXISTS last_nonce TEXT
    CHECK (last_nonce IS NULL OR char_length(last_nonce) BETWEEN 1 AND 128),
  ADD COLUMN IF NOT EXISTS last_nonce_at TIMESTAMPTZ;

-- No new index: the nonce is read and written only by lookup_id (the primary key), which is already the
-- access path for every session read. No new grant: the base migration's table-level
-- GRANT ... ON public.auth_sessions TO service_role already covers added columns, and anon/authenticated
-- remain denied (RLS deny-all + no column grant).
