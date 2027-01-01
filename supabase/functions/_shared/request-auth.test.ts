import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { extractBearerToken } from "./admin-client.ts";
import { issuedAtIsoFromClaims, requireAuthenticatedRequest } from "./request-auth.ts";
import { decideRevocation } from "./revocation-decision.ts";

Deno.test("extractBearerToken denies missing or malformed authorization headers", () => {
  assertEquals(extractBearerToken(new Request("https://example.test")), null);
  assertEquals(
    extractBearerToken(
      new Request("https://example.test", {
        headers: { Authorization: "Basic abc" },
      })
    ),
    null
  );
  assertEquals(
    extractBearerToken(
      new Request("https://example.test", {
        headers: { Authorization: "Bearer   " },
      })
    ),
    null
  );
});

Deno.test("extractBearerToken accepts only explicit bearer tokens", () => {
  assertEquals(
    extractBearerToken(
      new Request("https://example.test", {
        headers: { Authorization: "Bearer abc.def.ghi" },
      })
    ),
    "abc.def.ghi"
  );
});

// SEC-1 / RH1 — the issued-at used for the server-side revocation check must come
// from the token's own `iat` claim, and a token with no usable `iat` must be
// unverifiable (null → caller fails closed), never silently treated as not-revoked.
Deno.test("issuedAtIsoFromClaims derives issued-at ISO from a numeric iat claim", () => {
  // 2026-11-06T00:00:00Z = 1793923200 seconds.
  assertEquals(issuedAtIsoFromClaims({ sub: "u1", iat: 1793923200 }), "2026-11-06T00:00:00.000Z");
});

Deno.test(
  "issuedAtIsoFromClaims returns null when iat is absent or non-numeric (fail closed)",
  () => {
    assertEquals(issuedAtIsoFromClaims({ sub: "u1" }), null);
    assertEquals(issuedAtIsoFromClaims({ sub: "u1", iat: "1793923200" }), null);
    assertEquals(issuedAtIsoFromClaims({ sub: "u1", iat: Number.NaN }), null);
    assertEquals(issuedAtIsoFromClaims(null), null);
    assertEquals(issuedAtIsoFromClaims(undefined), null);
  }
);

// --- decideRevocation: the pure verdict the @security BDD scenarios also drive -----------------
const ISO = "2026-11-06T00:00:00.000Z";

Deno.test("decideRevocation: a revoked session is refused 401 (SEC-1 / RH1)", () => {
  assertEquals(decideRevocation({ issuedAtIso: ISO, revoked: true, revokeError: false }), {
    outcome: "session_revoked",
    status: 401,
    reason: "session_revoked",
  });
});

Deno.test(
  "decideRevocation: an indeterminate check is refused 503, retryable (not a sign-out verdict)",
  () => {
    assertEquals(decideRevocation({ issuedAtIso: ISO, revoked: null, revokeError: true }), {
      outcome: "revocation_check_failed",
      status: 503,
      reason: "revocation_check_failed",
    });
  }
);

Deno.test(
  "decideRevocation: a missing issued-at is refused 401 before any RPC (fail closed)",
  () => {
    assertEquals(decideRevocation({ issuedAtIso: null, revoked: null, revokeError: false }), {
      outcome: "missing_iat",
      status: 401,
      reason: "missing_iat",
    });
  }
);

Deno.test("decideRevocation: an active, determinate session is authenticated", () => {
  assertEquals(decideRevocation({ issuedAtIso: ISO, revoked: false, revokeError: false }), {
    outcome: "authenticated",
  });
});

// --- requireAuthenticatedRequest: the edge adapter wires the verdict to the HTTP response -------
// Injected fake user client (the test seam) drives getClaims + the is_session_revoked RPC, so the
// end-to-end edge path is proven without real Supabase env. `fn` is omitted so no audit/admin
// client is touched. This closes the gap that kept session-revocation.feature @pending.
function fakeUserClient(opts: {
  claims: unknown;
  rpcData?: boolean | null;
  rpcError?: { message: string } | null;
  onRpc?: () => void;
}): SupabaseClient {
  return {
    auth: {
      // deno-lint-ignore require-await
      getClaims: async (_token: string) => ({ data: { claims: opts.claims }, error: null }),
    },
    // deno-lint-ignore require-await
    rpc: async (_name: string, _args: unknown) => {
      opts.onRpc?.();
      return { data: opts.rpcData ?? null, error: opts.rpcError ?? null };
    },
  } as unknown as SupabaseClient;
}

const bearer = () =>
  new Request("https://edge.test/fn", { headers: { Authorization: "Bearer a.b.c" } });
const VALID_IAT = { sub: "u1", iat: 1793923200 };

Deno.test("requireAuthenticatedRequest: a revoked token is rejected 401 at the edge", async () => {
  const res = await requireAuthenticatedRequest(bearer(), undefined, {
    userClient: fakeUserClient({ claims: VALID_IAT, rpcData: true }),
  });
  assertEquals(res instanceof Response, true);
  assertEquals((res as Response).status, 401);
});

Deno.test(
  "requireAuthenticatedRequest: an indeterminate revocation check is 503 (retryable)",
  async () => {
    const res = await requireAuthenticatedRequest(bearer(), undefined, {
      userClient: fakeUserClient({ claims: VALID_IAT, rpcError: { message: "db down" } }),
    });
    assertEquals(res instanceof Response, true);
    assertEquals((res as Response).status, 503);
  }
);

Deno.test(
  "requireAuthenticatedRequest: a token with no iat is 401 and never queries revocation",
  async () => {
    let rpcCalled = false;
    const res = await requireAuthenticatedRequest(bearer(), undefined, {
      userClient: fakeUserClient({
        claims: { sub: "u1" },
        rpcData: false,
        onRpc: () => (rpcCalled = true),
      }),
    });
    assertEquals(res instanceof Response, true);
    assertEquals((res as Response).status, 401);
    assertEquals(rpcCalled, false);
  }
);

Deno.test(
  "requireAuthenticatedRequest: an active session returns the authenticated context",
  async () => {
    const res = await requireAuthenticatedRequest(bearer(), undefined, {
      userClient: fakeUserClient({ claims: VALID_IAT, rpcData: false }),
    });
    assertEquals(res instanceof Response, false);
    assertEquals((res as { userId: string }).userId, "u1");
  }
);
