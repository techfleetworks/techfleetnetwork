/**
 * session-store.queries — the Supabase-backed implementation of the BFF session store (SessionStorePort),
 * plus create/revoke writes, for the `auth-session` edge function (ADR 20261211).
 *
 * The auth service is the ONE owner of `auth_sessions` / `auth_dpop_jti` (migration 20261211120000); it
 * reaches them with the server role via getAdminClient() (the D-4 narrow role is a deploy-time credential
 * swap, not a code change here — ADR 20261118 P1). Every read maps a transport failure to `unavailable`,
 * NEVER to `not_found`/`revoked`, so the verify command keeps the fail-safe (ADR 20261106): a store that
 * cannot be read is `cannot_verify`, never a forced sign-out.
 *
 * Timestamps cross the boundary as ISO strings; this adapter is the one place that converts to/from the
 * epoch-ms the pure policy uses.
 */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type {
  SessionStorePort,
  SessionLookup,
  JtiRecord,
  StoredSession,
} from "./session-verify.ts";
import type { SessionAudience } from "./session-domain.ts";
import { auditEdgeEvent } from "../audit.ts";

interface AuthSessionRow {
  lookup_id: string;
  secret_sha256: string;
  bound_jkt: string;
  user_id: string;
  audience: string;
  issued_at: string;
  idle_expires_at: string;
  absolute_expires_at: string;
  revoked_at: string | null;
  last_nonce: string | null;
  last_nonce_at: string | null;
}

/** The row the edge inserts to create a session (instants precomputed by the handler from the registry). */
export interface NewSessionRow {
  lookupId: string;
  secretSha256: string;
  boundJkt: string;
  userId: string;
  audience: SessionAudience;
  deviceLabel?: string | null;
  issuedAtMs: number;
  idleExpiresAtMs: number;
  absoluteExpiresAtMs: number;
  /** The first server nonce, issued at creation so the client's first verify already has one to echo. */
  initialNonce: string;
  initialNonceAtMs: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const ms = (value: string): number => Date.parse(value);

function toStoredSession(row: AuthSessionRow): StoredSession {
  return {
    lookupId: row.lookup_id,
    secretSha256: row.secret_sha256,
    boundJkt: row.bound_jkt,
    userId: row.user_id,
    audience: row.audience === "admin" ? "admin" : "member",
    issuedAtMs: ms(row.issued_at),
    idleExpiresAtMs: ms(row.idle_expires_at),
    absoluteExpiresAtMs: ms(row.absolute_expires_at),
    revokedAtMs: row.revoked_at === null ? null : ms(row.revoked_at),
    lastNonce: row.last_nonce,
    lastNonceAtMs: row.last_nonce_at === null ? null : ms(row.last_nonce_at),
  };
}

export interface SessionStoreQueries extends SessionStorePort {
  /** Insert a freshly-created session. Returns false on any write failure (the handler reports + 503s). */
  insertSession(row: NewSessionRow): Promise<boolean>;
  /**
   * The post-verify row write, folded into ONE UPDATE (ADR 20261213): rotate the server nonce and, on a
   * successful verify, advance the idle deadline. Best-effort — a failure must NEVER fail an already-valid
   * verify, so it returns void and swallows the DB error (exactly the old touchIdle fail-safe, now also
   * covering the nonce). Pass `idleExpiresAtMs: null` on the nonce-required handshake (no idle advance: the
   * request did not verify). Only ever touches an un-revoked row.
   */
  writeSessionState(
    lookupId: string,
    state: { nonce: string; nonceAtMs: number; idleExpiresAtMs: number | null }
  ): Promise<void>;
  /** Positively revoke a session (idempotent: only an un-revoked row is updated). */
  revokeSession(lookupId: string, reason: string): Promise<boolean>;
}

/**
 * Build the session-store adapter. `ownerFn` is the edge function that owns this instance (defaults to
 * "auth-session" for the session plane); it labels the best-effort write-failure audit, so a nonce-write
 * failure triggered by a request to `auth-data` traces to `auth-data`, not to the session endpoint — the
 * store is now shared across both planes.
 */
export function createSessionStoreQueries(
  admin: SupabaseClient,
  ownerFn: string = "auth-session"
): SessionStoreQueries {
  return {
    async findByLookupId(lookupId: string): Promise<SessionLookup> {
      const { data, error } = await admin
        .from("auth_sessions")
        .select(
          "lookup_id, secret_sha256, bound_jkt, user_id, audience, issued_at, idle_expires_at, absolute_expires_at, revoked_at, last_nonce, last_nonce_at"
        )
        .eq("lookup_id", lookupId)
        .maybeSingle();
      if (error) return { kind: "unavailable" };
      if (!data) return { kind: "not_found" };
      return { kind: "found", session: toStoredSession(data as AuthSessionRow) };
    },

    async recordJtiIfNew(jti: string, expiresAtMs: number): Promise<JtiRecord> {
      // Insert is the atomic claim: a unique-violation (23505) on the jti primary key is a replay. Any
      // other error means we could not check — fail CLOSED to `unavailable` (the command never accepts a
      // proof whose replay status is unknown).
      const { error } = await admin
        .from("auth_dpop_jti")
        .insert({ jti, expires_at: iso(expiresAtMs) });
      if (!error) return "new";
      if (error.code === "23505") return "replay";
      return "unavailable";
    },

    async writeSessionState(
      lookupId: string,
      state: { nonce: string; nonceAtMs: number; idleExpiresAtMs: number | null }
    ): Promise<void> {
      // ONE best-effort UPDATE (ADR 20261213): rotate the nonce, and on a successful verify also advance
      // idle. A failure must never fail the verify (the handler returns 200 regardless) — we swallow the
      // DB error, exactly the old touchIdle fail-safe, now also covering the nonce (an un-rotated nonce
      // just makes the next request re-handshake). Never touches a revoked row; idle is capped by the
      // handler before it reaches here. The two column writes are one statement, so the row is never half
      // updated.
      const patch: Record<string, string> = {
        last_nonce: state.nonce,
        last_nonce_at: iso(state.nonceAtMs),
      };
      if (state.idleExpiresAtMs !== null) patch.idle_expires_at = iso(state.idleExpiresAtMs);
      // Best-effort: NEVER fail the verify (a thrown/rejected call would otherwise 500 an already-valid
      // verify). But REPORT the failure (scoped rule "errors are reported") so a persistent write failure
      // — e.g. a column-grant regression degrading every request to a nonce re-handshake — is not silent.
      try {
        const { error } = await admin
          .from("auth_sessions")
          .update(patch)
          .eq("lookup_id", lookupId)
          .is("revoked_at", null);
        if (error) {
          void auditEdgeEvent(admin, {
            fn: ownerFn,
            event: "auth_session_state_write_failed",
            table: "auth_sessions",
            userId: null,
            severity: "warn",
            errorMessage: error.message,
            fields: ["op:write_session_state"],
          });
        }
      } catch (e) {
        void auditEdgeEvent(admin, {
          fn: ownerFn,
          event: "auth_session_state_write_failed",
          table: "auth_sessions",
          userId: null,
          severity: "warn",
          errorMessage: e instanceof Error ? e.message : String(e),
          fields: ["op:write_session_state", "mode:threw"],
        });
      }
    },

    async insertSession(row: NewSessionRow): Promise<boolean> {
      const { error } = await admin.from("auth_sessions").insert({
        lookup_id: row.lookupId,
        secret_sha256: row.secretSha256,
        bound_jkt: row.boundJkt,
        user_id: row.userId,
        audience: row.audience,
        device_label: row.deviceLabel ?? null,
        issued_at: iso(row.issuedAtMs),
        idle_expires_at: iso(row.idleExpiresAtMs),
        absolute_expires_at: iso(row.absoluteExpiresAtMs),
        last_nonce: row.initialNonce,
        last_nonce_at: iso(row.initialNonceAtMs),
      });
      return !error;
    },

    async revokeSession(lookupId: string, reason: string): Promise<boolean> {
      const { error } = await admin
        .from("auth_sessions")
        .update({ revoked_at: new Date().toISOString(), revoked_reason: reason.slice(0, 64) })
        .eq("lookup_id", lookupId)
        .is("revoked_at", null);
      return !error;
    },
  };
}
