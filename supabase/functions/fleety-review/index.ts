// @edge-auth required — verify_jwt=true; member-facing. Fleety's "review my work against the
// SPF" coach. A member submits a deliverable they've produced (Figma/doc link or pasted text)
// tied to an SPF target; Fleety fetches + extracts it, compares to the SPF expectations, and
// returns advice (strengths, gaps, next steps). SECURITY: SSRF allow-list on the fetch (lib.ts),
// untrusted-material framing in the prompt, bounded size/time, member auth. DeepSeek via
// OpenRouter with the US-provider residency pin (same as techfleet-chat).
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { withAuditWrapper } from "../_shared/audit.ts";
import {
  type FleetyTrace,
  parseUsage,
  startFleetyTrace,
} from "../_shared/observability/braintrust.ts";
import { fetchMaterialText, FigmaAuthError } from "../_shared/material-fetch.ts";
import { emitFigmaTokenAlert, FIGMA_REVIEW_UNAVAILABLE_MESSAGE } from "../_shared/figma-health.ts";
import { htmlToPlainText } from "../_shared/html-to-text.ts";
import { US_INFERENCE_PROVIDERS } from "../_shared/llm/port.ts";
import {
  buildSpfKbRow,
  groupSteps,
  type SpfRow,
  type WorkshopStep,
} from "../fleety-embed/spf-kb.ts";
import { buildReviewPrompt, capMaterial, validateReviewInput } from "./lib.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const REVIEW_MODEL = Deno.env.get("FLEETY_LLM_MODEL") || "deepseek/deepseek-v4-pro";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/** Assemble the SPF expectations text for a target by reusing the spf-kb content builder. */
// deno-lint-ignore no-explicit-any
async function loadExpectations(
  admin: SupabaseClient<any, any, any>,
  targetType: string,
  slug: string
): Promise<{ name: string; expectations: string } | null> {
  const { data: rows } = await admin
    .from("spf_entity")
    .select("entity_type,slug,name,description,data")
    .eq("entity_type", targetType)
    .eq("slug", slug)
    .eq("is_active", true)
    .limit(1);
  const row = (rows ?? [])[0] as SpfRow | undefined;
  if (!row) return null;

  // For a workshop, fold in its ordered steps (same as the KB embedding does).
  let steps: Map<string, WorkshopStep[]> | undefined;
  if (targetType === "workshop") {
    const { data: stepRows } = await admin
      .from("spf_entity")
      .select("entity_type,slug,name,description,data")
      .eq("entity_type", "workshop_step")
      .eq("is_active", true);
    steps = groupSteps((stepRows ?? []) as SpfRow[]);
  }
  const kb = buildSpfKbRow(row, steps);
  return { name: row.name, expectations: kb?.content ?? row.description ?? "" };
}

/**
 * Minimal output hardening (this is Fleety's own text; strip any stray active
 * markup). Delegates to the shared HTML→text owner (fixpoint strip, robust vs
 * nested `<scr<script>ipt>` and odd end-tags). The client renders this as text.
 */
function sanitize(text: string): string {
  return htmlToPlainText(text, { preserveLineBreaks: true }).replace(/javascript\s*:/gi, "");
}

serve(
  withAuditWrapper("fleety-review", async (req, ctx) => {
    if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

    // Member auth (JWT).
    const authHeader = req.headers.get("Authorization") || "";
    if (!authHeader.startsWith("Bearer ")) return json({ error: "Unauthorized" }, 401);
    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const {
      data: { user },
    } = await userClient.auth.getUser();
    if (!user) return json({ error: "Unauthorized" }, 401);

    const raw = await req.json().catch(() => null);
    const v = validateReviewInput(raw);
    if (!v.ok) return json({ error: v.error }, 400);
    const { material, target } = v.input;

    // Braintrust observability (ADR-0073); declared here so the finally can finalise it.
    let trace: FleetyTrace | null = null;

    try {
      const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

      // SPF expectations for the target.
      const exp = await loadExpectations(admin, target.type, target.slug);
      if (!exp) {
        return json({ error: `No SPF ${target.type} found for slug "${target.slug}".` }, 404);
      }

      // Member material (bounded).
      let materialText = "";
      if (material.type === "text") {
        materialText = capMaterial(material.value);
      } else {
        // Shared fetcher: SSRF-guarded + bounded, and routes Figma links to the Figma REST API
        // (a plain fetch of a figma.com URL returns the app's JS bundle, not the design).
        try {
          materialText = capMaterial(await fetchMaterialText(material.value));
        } catch (e) {
          // Our Figma token is dead (tal-9000) — distinct from a board the member didn't share. Fire
          // ONE loud ops alert and tell the member honestly it's on our end, with a path that works
          // right now. `admin` is in scope here, so the alert goes out before we return.
          if (e instanceof FigmaAuthError) {
            await emitFigmaTokenAlert(admin, { surface: "fleety-review", status: e.status });
            return json({ error: FIGMA_REVIEW_UNAVAILABLE_MESSAGE }, 503);
          }
          throw e; // SSRF / "figma:" guidance / transient → handled by the outer catch
        }
      }

      const { system, user: userMsg } = buildReviewPrompt({
        targetType: target.type,
        targetName: exp.name,
        expectations: exp.expectations,
        material: materialText,
      });

      const apiKey = Deno.env.get("LLM_API_KEY");
      if (!apiKey) return json({ error: "Review service is not configured" }, 500);

      trace = startFleetyTrace({
        fn: "fleety-review",
        traceId: ctx.traceId,
        userId: user.id,
        question: userMsg,
        metadata: { target_type: target.type, target_slug: target.slug },
      });
      const span = trace.llmSpan("answer", userMsg, { model: REVIEW_MODEL, streamed: false });

      const resp = await fetch(OPENROUTER_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: REVIEW_MODEL,
          temperature: 0,
          seed: 1,
          max_tokens: 1400,
          ...(REVIEW_MODEL.includes("deepseek")
            ? { provider: { only: US_INFERENCE_PROVIDERS, allow_fallbacks: true } }
            : {}),
          messages: [
            { role: "system", content: system },
            { role: "user", content: userMsg },
          ],
        }),
      });
      if (!resp.ok) {
        return json({ error: "Review service temporarily unavailable" }, 502);
      }
      const data = await resp.json();
      const review = sanitize(String(data?.choices?.[0]?.message?.content ?? "").trim());
      if (!review) return json({ error: "Review service returned no content" }, 502);

      span.log({ output: review, metrics: parseUsage(data?.usage) });
      span.end();
      trace.log({ output: review });

      return json({
        ok: true,
        target: { type: target.type, slug: target.slug, name: exp.name },
        review,
      });
    } catch (e) {
      trace?.setError(e);
      // SSRF/validation and our own safe "figma:" guidance surface as 400 (both are user-facing and
      // leak no internals); everything else is generic so no internals escape.
      const msg = e instanceof Error ? e.message : "Review failed";
      const userFacing = /^SSRF:/.test(msg) || /^figma:/.test(msg);
      const status = userFacing ? 400 : 500;
      console.error("fleety-review error");
      return json({ error: userFacing ? msg : "Review failed" }, status);
    } finally {
      // Finalise on every exit; no-op when disabled or never created.
      if (trace) void trace.finish();
    }
  })
);
