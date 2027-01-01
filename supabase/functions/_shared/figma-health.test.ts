// @security — unit tests for the shared Figma-health owner (tal-9000). Proves: the dead-token ops
// alert goes out via record_event → ops_events (never a direct insert), stays best-effort (never
// throws, so telemetry can't break a member's turn), and the liveness probe reports a dead token
// WITHOUT ever leaking it. No real network — fetch is stubbed. Runs in the deno edge test gate.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  checkFigmaTokenLive,
  emitFigmaTokenAlert,
  FIGMA_TOKEN_ALERT_KIND,
  getFigmaToken,
} from "./figma-health.ts";

Deno.test(
  "emitFigmaTokenAlert writes ops_events via record_event at ERROR severity, no token in payload",
  async () => {
    const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const recorder = {
      rpc: (fn: string, args: Record<string, unknown>) => {
        calls.push({ fn, args });
        return Promise.resolve({ error: null });
      },
    };
    await emitFigmaTokenAlert(recorder, {
      surface: "fleety-review",
      status: 401,
      requestId: "req-1",
    });

    assertEquals(calls.length, 1);
    assertEquals(calls[0].fn, "record_event"); // the ONE write path (arch gate / ADR-0060), not a raw insert
    assertEquals(calls[0].args.p_sink, "ops_events");
    assertEquals(calls[0].args.p_kind, FIGMA_TOKEN_ALERT_KIND);
    assertEquals(calls[0].args.p_severity, "error");
    const payload = calls[0].args.p_payload as Record<string, unknown>;
    assertEquals(payload.surface, "fleety-review");
    assertEquals(payload.status, 401);
    assertEquals(payload.source, "fleety");
    // Nothing token-shaped ever rides in the alert.
    assert(!JSON.stringify(calls[0].args).includes("figd"), "no Figma token in the alert payload");
  }
);

Deno.test(
  "emitFigmaTokenAlert is best-effort: it never throws when the sink errors or rejects",
  async () => {
    const erroring = { rpc: () => Promise.resolve({ error: new Error("db down") }) };
    await emitFigmaTokenAlert(erroring, { surface: "techfleet-chat" }); // must resolve, not throw
    const rejecting = { rpc: () => Promise.reject(new Error("network")) };
    await emitFigmaTokenAlert(rejecting, { surface: "techfleet-chat" }); // must resolve, not throw
  }
);

Deno.test("getFigmaToken prefers FLEETY_FIGMA_TOKEN over FIGMA_TOKEN", () => {
  const f = Deno.env.get("FLEETY_FIGMA_TOKEN");
  const g = Deno.env.get("FIGMA_TOKEN");
  try {
    Deno.env.set("FLEETY_FIGMA_TOKEN", "figd_fleety");
    Deno.env.set("FIGMA_TOKEN", "figd_shared");
    assertEquals(getFigmaToken(), "figd_fleety");
    Deno.env.delete("FLEETY_FIGMA_TOKEN");
    assertEquals(getFigmaToken(), "figd_shared");
  } finally {
    restoreEnv("FLEETY_FIGMA_TOKEN", f);
    restoreEnv("FIGMA_TOKEN", g);
  }
});

Deno.test("checkFigmaTokenLive: reports not-configured when no token is set", async () => {
  const f = Deno.env.get("FLEETY_FIGMA_TOKEN");
  const g = Deno.env.get("FIGMA_TOKEN");
  try {
    Deno.env.delete("FLEETY_FIGMA_TOKEN");
    Deno.env.delete("FIGMA_TOKEN");
    assertEquals(await checkFigmaTokenLive(), { configured: false });
  } finally {
    restoreEnv("FLEETY_FIGMA_TOKEN", f);
    restoreEnv("FIGMA_TOKEN", g);
  }
});

Deno.test(
  "checkFigmaTokenLive: live on 200, dead on 401, unreachable→status 0 — and never returns the token",
  async () => {
    const orig = globalThis.fetch;
    const g = Deno.env.get("FIGMA_TOKEN");
    try {
      Deno.env.set("FIGMA_TOKEN", "figd_secret_value");

      globalThis.fetch = (() =>
        Promise.resolve(new Response("{}", { status: 200 }))) as typeof fetch;
      const ok = await checkFigmaTokenLive();
      assertEquals(ok, { configured: true, live: true, status: 200 });

      globalThis.fetch = (() =>
        Promise.resolve(new Response("Unauthorized", { status: 401 }))) as typeof fetch;
      const dead = await checkFigmaTokenLive();
      assertEquals(dead, { configured: true, live: false, status: 401 });

      globalThis.fetch = (() => Promise.reject(new Error("offline"))) as typeof fetch;
      const unreachable = await checkFigmaTokenLive();
      assertEquals(unreachable, { configured: true, live: false, status: 0 });

      // The token is sent only in the X-Figma-Token header; it never appears in the returned shape.
      assert(!JSON.stringify(dead).includes("figd_secret_value"), "token must never be returned");
    } finally {
      globalThis.fetch = orig;
      restoreEnv("FIGMA_TOKEN", g);
    }
  }
);

function restoreEnv(name: string, prev: string | undefined): void {
  if (prev === undefined) Deno.env.delete(name);
  else Deno.env.set(name, prev);
}
