// Deno-runtime tests for the narrow-role data seam's FAIL-CLOSED contract. Addresses 05b-ii arch-review
// finding L3: the seam's guarantee — "the data reach is reachable only when the narrow-role credential is
// present, and is refused (never a broader-credential fallback) when it is absent" — was documented but
// enforced by no test. These make it PROVEN: the one place that resolves the data-plane credential returns
// null and reports "not provisioned" whenever AUTH_SVC_DB_URL is unset or empty, which is its state today.
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { resolveNarrowDataUrl, dataReachProvisioned } from "./narrow-db.ts";

const KEY = "AUTH_SVC_DB_URL";

Deno.test(
  "AUTH-DATA-NDB01: with no AUTH_SVC_DB_URL the seam fails closed (null / not provisioned)",
  () => {
    Deno.env.delete(KEY);
    assertEquals(resolveNarrowDataUrl(), null);
    assertEquals(dataReachProvisioned(), false);
  }
);

Deno.test("AUTH-DATA-NDB02: an empty AUTH_SVC_DB_URL is still closed (treated as absent)", () => {
  Deno.env.set(KEY, "");
  try {
    assertEquals(resolveNarrowDataUrl(), null);
    assertEquals(dataReachProvisioned(), false);
  } finally {
    Deno.env.delete(KEY);
  }
});

Deno.test(
  "AUTH-DATA-NDB03: once the narrow-role URL is set, the seam reports it provisioned (verbatim)",
  () => {
    const url = "postgres://auth_svc@pooler.example:6543/postgres";
    Deno.env.set(KEY, url);
    try {
      // Returns the narrow-role URL exactly — there is no code path that substitutes a broader credential.
      assertEquals(resolveNarrowDataUrl(), url);
      assertEquals(dataReachProvisioned(), true);
    } finally {
      Deno.env.delete(KEY);
    }
  }
);
