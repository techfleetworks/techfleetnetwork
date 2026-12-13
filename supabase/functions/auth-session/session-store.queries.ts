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
  };
}

export interface SessionStoreQueries extends SessionStorePort {
  /** Insert a freshly-created session. Returns false on any write failure (the handler reports + 503s). */
  insertSession(row: NewSessionRow): Promise<boolean>;
  /** Positively revoke a session (idempotent: only an un-revoked row is updated). */
  revokeSession(lookupId: string, reason: string): Promise<boolean>;
}

export function createSessionStoreQueries(admin: SupabaseClient): SessionStoreQueries {
  return {
    async findByLookupId(lookupId: string): Promise<SessionLookup> {
      const { data, error } = await admin
        .from("auth_sessions")
        .select(
          "lookup_id, secret_sha256, bound_jkt, user_id, audience, issued_at, idle_expires_at, absolute_expires_at, revoked_at"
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

    async touchIdle(lookupId: string, idleExpiresAtMs: number): Promise<void> {
      // Best-effort: a failure here must never fail the verify (the command already treats a throw as
      // non-critical). We swallow the DB error rather than throw, and never advance past absolute (the
      // handler computes idleExpiresAtMs with the absolute cap already applied).
      await admin
        .from("auth_sessions")
        .update({ idle_expires_at: iso(idleExpiresAtMs) })
        .eq("lookup_id", lookupId)
        .is("revoked_at", null);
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
