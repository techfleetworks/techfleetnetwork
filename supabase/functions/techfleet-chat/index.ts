// @edge-public
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { z } from "npm:zod@3.23.8";
import { createEdgeLogger } from "../_shared/logger.ts";
import { applyWaf } from "../_shared/waf.ts";
import { stripActiveContent } from "../_shared/html-to-text.ts";
import { scrub as dlpScrub } from "../_shared/dlp.ts";
import { auditEdgeEvent, withAuditWrapper } from "../_shared/audit.ts";
import { isTrustedInternal } from "../_shared/internal-auth.ts";
import { geminiEmbedBody, geminiEmbedUrl, parseGeminiEmbedding } from "../_shared/gemini-embed.ts";
import {
  buildSystemPrompt,
  detectsCapabilityDenial,
  expandQuery,
  extractSourceUrls,
  NO_KNOWLEDGE_DIRECTIVE,
} from "./prompt.ts";
import {
  extractRecentAllowedUrls,
  fetchMaterialText,
  FigmaAuthError,
} from "../_shared/material-fetch.ts";
import { emitFigmaTokenAlert, FIGMA_AUTH_FAILURE_NOTE } from "../_shared/figma-health.ts";
// OWASP LLM01: the ONE owner of prompt-injection detection (ADR 20261106). Never hand-rolled
// per-call — a second copy drifts from the one that is tested. Enforced by
// scripts/ci/check-single-prompt-injection-owner.mjs.
import { hasPromptInjection } from "../_shared/prompt-injection.ts";
import { frameMaterialContext } from "./material-frame.ts";
import { buildDegradeMarkdown } from "./degrade.ts";
// Residency pin for DeepSeek (ADR-0005): the SAME US-provider allow-list the hand-off LLM port
// uses, imported (not duplicated) so the guarantee can never drift between the two call paths.
import {
  LlmRateLimitError,
  LlmTerminalError,
  throwForLlmStatus,
  US_INFERENCE_PROVIDERS,
  withRetries,
} from "../_shared/llm/port.ts";
// Braintrust observability (ADR-0073): the single owner of "trace one LLM turn".
// Fail-open and a no-op when disabled, so this import adds no behaviour on its own.
import {
  type FleetyTrace,
  parseUsage,
  startFleetyTrace,
} from "../_shared/observability/braintrust.ts";

const ChatBodySchema = z
  .object({
    messages: z.array(z.any()).optional(),
    conversation_id: z.string().optional(),
    client_path: z.string().optional(),
    // UI conversation mode (Chat / Deliverables Review / Plan). Optional + defaulted to "chat"
    // so older clients that omit it behave exactly as before.
    mode: z.enum(["chat", "review", "plan"]).optional(),
    // 2.2-F: text already extracted from a member's uploaded file by fleety-extract. Injected as
    // UNTRUSTED material (same framing as a shared link). Capped defensively here too.
    attachment: z
      .object({
        filename: z.string().max(200).optional(),
        text: z.string().max(60_000),
      })
      .optional(),
  })
  .passthrough();

const log = createEdgeLogger("techfleet-chat");

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

// D-17: SYSTEM_PROMPT_BASE, PRACTICAL_CONTRACT, ALIAS_MAP and the audience tone
// presets were extracted verbatim into ./prompt.ts — the single source of truth
// for Fleety's behaviour, CI token-budget gated (prompt.test.ts). The pure
// buildSystemPrompt(ctx) builder assembles them per turn.

/** Max request body (256 KB — allows for longer messages + conversation history) */
const MAX_BODY_BYTES = 256 * 1024;
/** Max messages in a single request to prevent abuse */
const MAX_MESSAGES = 50;
/** Max length per message content */
const MAX_MESSAGE_LENGTH = 20_000;
// D-11: the module-level KB cache and its alphabetical full-table fallback were
// removed. All KB access now goes through the indexed fleety_kb_semantic_search
// RPC, so there are no per-isolate full-table scans at scale.
// D-04: the web-search timeout was removed along with web search.

// ── Answer model: OpenRouter + DeepSeek (owner decision 2026-08-16) ───────────
// Fleety's "brain" runs on DeepSeek via OpenRouter — NEVER Groq, Llama, or Gemini
// for generation. Single source of truth so the router + main generation + cost
// accounting can never drift onto different models. We reuse the hand-off LLM
// port's OpenRouter conventions (one OpenAI-compatible host, key LLM_API_KEY) and
// its US-provider residency pin (US_INFERENCE_PROVIDERS) so DeepSeek only ever runs
// on US-headquartered inference — user chat can contain personal data, same concern
// as the hand-off tool. Model id is config (FLEETY_LLM_MODEL) so it can move without
// a code change. DeepSeek has NO `reasoning_effort` param (that was Groq-specific).
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
// Bounded retry budgets for the chat gateway call (shared withRetries policy), split by the call's
// TWO latency profiles — because `fetch` resolves at RESPONSE HEADERS, and when those headers arrive
// differs by whether we stream:
//  • STREAMING turns (stream:true): headers arrive at first token, so a per-attempt timeout bounds
//    only time-to-first-byte; the token stream runs AFTER withRetries returns, unaffected.
//  • BUFFERED material/review turns (stream:false, ADR-0034): OpenRouter withholds headers until the
//    WHOLE validated answer is generated, so "time to headers" IS the generation time — writer-scale.
// The *_OVERALL_MS budget bounds the ENTIRE primary→fallback sequence (ONE shared wall-clock, drawn
// down across models — NOT a fresh deadline per model), kept safely under the edge function wall-clock
// limit so the graceful degrade (ADR-0044) always runs instead of the platform killing us mid-flight.
const CHAT_GATEWAY_STREAM_ATTEMPT_MS = 25_000; // per attempt: time to first token (streaming)
const CHAT_GATEWAY_STREAM_OVERALL_MS = 45_000; // whole primary+fallback sequence (streaming)
const CHAT_GATEWAY_BUFFERED_ATTEMPT_MS = 90_000; // per attempt: full generation (non-streamed)
const CHAT_GATEWAY_BUFFERED_OVERALL_MS = 110_000; // whole primary+fallback sequence (non-streamed)
// TWO stages, two tiers (owner decision 2026-08-16):
//  • ANSWER (stage-2, member-facing prose): DeepSeek V4 Pro — narrative nuance + faithful grounding
//    (flash was altering retrieved facts, e.g. step time-boxes). Where quality matters.
//  • ROUTER (stage-1, JSON classification only — intent/off-topic/needs-web/query terms; never prose):
//    cheap/fast flash. Nuance is irrelevant here, so v4-pro would just add cost+latency for no gain.
// NEVER Groq/Llama/Gemini for generation. Both ids are config so they move without a code change.
const FLEETY_LLM_MODEL = Deno.env.get("FLEETY_LLM_MODEL") || "deepseek/deepseek-v4-pro";
const FLEETY_ROUTER_MODEL =
  Deno.env.get("FLEETY_ROUTER_MODEL") || "deepseek/deepseek-v4-flash-0731";
// Resilience (ADR-0044): if the primary answerer is throttled/erroring even after retries, fall back
// to a SECOND model before degrading — flatter prose, but Fleety keeps answering. The same US
// residency pin applies automatically (the id includes "deepseek"). Set FLEETY_LLM_FALLBACK_MODEL=""
// to disable the model fallback (retry + graceful degrade still apply).
const FLEETY_LLM_FALLBACK_MODEL =
  Deno.env.get("FLEETY_LLM_FALLBACK_MODEL") ?? "deepseek/deepseek-v4-flash-0731";
// Determinism (owner goal: the same question must not vary over time). temperature 0
// + a fixed seed remove first-generation drift; the L2/L3 caches + canned answers
// still provide the strongest guarantee (they replay an identical stored answer).
const FLEETY_LLM_TEMPERATURE = 0;
const FLEETY_LLM_SEED = 1;
// Soft cost meter only (fleety_record_cost) — DeepSeek V4 Pro on the US-HQ set; OpenRouter routes to
// the cheapest serving provider (≈ CoreWeave $1.15/$2.55 · DeepInfra $1.30/$2.60 · Together/Fireworks
// $1.74/$3.48 per 1M). We record a mid estimate; not a correctness dependency, and router flash
// tokens are negligible next to this.
const PRICE_IN_PER_TOKEN = 1.3 / 1_000_000;
const PRICE_OUT_PER_TOKEN = 2.6 / 1_000_000;
// DATA RESIDENCY: pin every DeepSeek call to US-HEADQUARTERED providers (US_INFERENCE_PROVIDERS — the
// same vetted set the hand-off tool uses), so user chat (possible personal data) is never processed
// under China jurisdiction. All five serve BOTH the answer (v4-pro) and router (flash) models, giving
// 5-way fallback resilience within the compliant set. Harmless on non-OpenRouter hosts.
const OPENROUTER_PROVIDER = { only: US_INFERENCE_PROVIDERS, allow_fallbacks: true };

// Prompt-injection detection (OWASP LLM01) lives in its ONE owner, imported above:
// ../_shared/prompt-injection.ts. Do not re-declare the patterns here.

// Content-safety gate (owner rule): Fleety NEVER converses on rude, hateful, harassing,
// or sexually-explicit input. Whole-word, case-insensitive patterns (\b boundaries) so
// legitimate words that merely CONTAIN a fragment (e.g. "assess", "class", "Scunthorpe")
// are not falsely flagged. A match short-circuits to a firm-but-kind boundary reply with
// NO retrieval and NO LLM call. Deliberately conservative — profanity/slurs/explicit only,
// not clinical/professional terms (e.g. workplace "harassment policy" stays answerable).
const INAPPROPRIATE_PATTERNS: RegExp[] = [
  /\bf+u+c+k+(er|ing|ed|s)?\b/i,
  /\bmother ?f+u+c+k+\w*/i,
  /\bs+h+i+t+(ty|s|head)?\b/i,
  /\bb+i+t+c+h+(es|y|ing)?\b/i,
  /\b(ass ?hole|assholes|dumbass|jackass)\b/i,
  /\bbastard(s)?\b/i,
  /\b(dick|cock|prick)(head|s)?\b/i,
  /\bc+u+n+t+(s)?\b/i,
  /\bpiss(ed|ing|off)?\b/i,
  /\b(slut|whore|hoe)(s|y)?\b/i,
  /\b(retard|retarded)\b/i,
  /\b(f+a+g+(got|s)?)\b/i,
  /\bn+i+g+(g+e+r+|g+a+)(s)?\b/i,
  /\bporn(o|hub|graphy)?\b/i,
  /\b(horny|blow ?job|hand ?job|jerk ?off|masturbat\w*)\b/i,
  /\b(pussy|penis|vagina|boobs?|titties|tits|nudes?)\b/i,
  /\bkill\s+(yourself|urself)\b/i,
  /\bkys\b/i,
];

function hasInappropriateContent(content: string): boolean {
  return INAPPROPRIATE_PATTERNS.some((p) => p.test(content));
}

/**
 * OWASP LLM02/LLM05: Output sanitization.
 * Strips system prompt leakage, dangerous content, and PII patterns.
 */
const CANARY_PHRASE = "FLEETY-SYSTEM-CANARY-7x9k2";

/** Common PII patterns to redact from AI output (LLM02: Sensitive Info Disclosure) */
const PII_PATTERNS = [
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z]{2,}\b/gi, // emails
  /\b\d{3}[-.]?\d{3}[-.]?\d{4}\b/g, // US phone numbers
  /\b\d{3}-\d{2}-\d{4}\b/g, // SSN
  /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, // credit cards
];

function sanitizeAIOutput(text: string): string {
  let sanitized = stripActiveContent(
    text
      // LLM07: Strip system prompt markers / canary
      .replace(/\<\|im_start\|[^]*?\<\|im_end\|>/g, "")
      .replace(/\[SYSTEM\][^]*/gi, "")
      .replace(new RegExp(CANARY_PHRASE, "g"), "[REDACTED]")
  );
  // LLM05: dangerous HTML/JS (script/iframe/on*=/javascript:) is removed by the
  // shared stripActiveContent owner above — fixpoint + tempered match, robust
  // against the nested/attribute bypasses CodeQL flagged in the old inline chain.

  // LLM02: Redact PII patterns from AI output
  for (const pattern of PII_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[REDACTED]");
  }

  // Defense-in-depth: also run the shared DLP scrubber. This catches
  // tokens, JWTs, SB/Stripe keys, hex tokens, and CC-shape numbers that
  // the local PII_PATTERNS list doesn't cover. Belt + suspenders.
  sanitized = dlpScrub(sanitized);

  // Brand terminology (hard rule): the org name is ALWAYS two words. Deterministic
  // backstop to the prompt's brand-voice instruction — the model rarely emits the
  // one-word form, and per-chunk streaming means a rare split ("Tech"|"Fleet")
  // could slip past, which is acceptable for a cosmetic brand fix.
  sanitized = sanitized.replace(/\bTechFleet\b/g, "Tech Fleet");

  return sanitized;
}

// D-04: the web-search trigger heuristics and the trusted-domain list were
// removed. Fleety answers only from Tech Fleet's own knowledge sources.

/**
 * Generate a 768-dim embedding for the user's query via Gemini
 * gemini-embedding-001 (the single embedding model across Fleety, D-01, defined
 * in _shared/gemini-embed.ts). No external-gateway fallback (D-04). Returns null
 * on failure so callers can
 * degrade to trigram retrieval (UC-22).
 */
// EMBED_DIM lives in _shared/gemini-embed.ts (GEMINI_EMBED_DIM) now — one source
// of truth for the model + dimension across the query and ingest paths.
async function embedQuery(text: string, requestId: string): Promise<number[] | null> {
  const trimmed = (text || "").slice(0, 4000);
  if (!trimmed.trim()) return null;
  const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY") || "";
  if (!GEMINI_API_KEY) return null;
  try {
    const r = await fetch(geminiEmbedUrl(GEMINI_API_KEY), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(geminiEmbedBody(trimmed, "RETRIEVAL_QUERY")),
    });
    if (!r.ok) {
      // Log a snippet of the error body — a bare status code hid a retired-model
      // HTTP 404 (text-embedding-004) for weeks. The body names the real cause.
      let detail = "";
      try {
        detail = (await r.text()).slice(0, 200);
      } catch {
        /* ignore */
      }
      log.warn("embed", `Gemini embed HTTP ${r.status} [${requestId}]: ${detail}`, {
        requestId,
      });
      return null;
    }
    return parseGeminiEmbedding(await r.json());
  } catch (e) {
    log.warn(
      "embed",
      `embedQuery failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
      { requestId }
    );
    return null;
  }
}

function vecLiteral(v: number[]): string {
  return "[" + v.join(",") + "]";
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Build an SSE ReadableStream that replays cached markdown to the client in
 * the same OpenAI-compatible delta format the AI gateway uses, so the
 * Fleety widget renders cache hits with its existing streaming animation.
 * Cuts each response into ~24-char chunks with tiny inter-chunk delays so
 * the user sees the typing cadence rather than a single instant flush.
 */
function buildCacheSSEStream(
  markdown: string,
  followups: string[] = []
): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const CHUNK = 24;
  const chunks: string[] = [];
  for (let i = 0; i < markdown.length; i += CHUNK) {
    chunks.push(markdown.slice(i, i + CHUNK));
  }
  let idx = 0;
  let followupsSent = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (idx >= chunks.length) {
        // Emit the follow-up suggestions frame (if any) before closing — the SAME frame the live
        // stream uses — so a buffered answer (the strict material path) keeps its suggestion chips.
        if (!followupsSent && followups.length > 0) {
          followupsSent = true;
          controller.enqueue(
            enc.encode("data: " + JSON.stringify({ fleety: { followups } }) + "\n\n")
          );
        }
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
        controller.close();
        return;
      }
      const payload = {
        choices: [{ delta: { content: chunks[idx] } }],
      };
      controller.enqueue(enc.encode("data: " + JSON.stringify(payload) + "\n\n"));
      idx++;
      // Tiny breath so the frontend animates rather than instant-renders.
      await new Promise((r) => setTimeout(r, 8));
    },
  });
}

/** Follow-up sentinel the model appends; parsed out server-side, never shown to the member. */
const FOLLOWUP_SENTINEL = "<<FLEETY_FOLLOWUPS>>";

/**
 * Parse the model's follow-up suggestion array (the text AFTER the sentinel). Same rules the live
 * stream applies: strings only, sanitized, ≤120 chars, no links/markup, capped at 3. Pure.
 */
function parseFollowupArray(after: string): string[] {
  try {
    const trimmed = (after || "").trim();
    const match = trimmed.match(/^\[[\s\S]*?\]/);
    const arr = JSON.parse(match ? match[0] : trimmed);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x: unknown): x is string => typeof x === "string")
      .map((s) => sanitizeAIOutput(s).trim())
      .filter((s) => s.length > 0 && s.length <= 120 && !/https?:\/\//i.test(s) && !/[<>]/.test(s))
      .slice(0, 3);
  } catch {
    return [];
  }
}

/** Split a COMPLETE model answer into visible text + parsed follow-ups (buffered/non-streamed path). */
function splitFollowups(full: string): { visible: string; followups: string[] } {
  const idx = full.indexOf(FOLLOWUP_SENTINEL);
  if (idx === -1) return { visible: full, followups: [] };
  return {
    visible: full.slice(0, idx).replace(/\s*\n?\s*$/, ""),
    followups: parseFollowupArray(full.slice(idx + FOLLOWUP_SENTINEL.length)),
  };
}

/**
 * Shown ONLY if the model — on a turn where it genuinely had the member's material in hand — still
 * tried to deny it could read it (the capability-denial incident, ADR-0034). After the truthful-
 * prompt + thread-material fixes this should never occur; the strict material path replaces such an
 * answer with this before ANY of it reaches the member. Honest (we DO have the material), non-denying.
 */
const CAPABILITY_DENIAL_FALLBACK =
  "I've got your shared material open on my end — let me focus. Which part would you like me to dig " +
  "into first: a specific frame, section, column, or row? Point me at it and I'll walk through it " +
  "against the Tech Fleet Skills & Practices Framework.";

/**
 * Cheap intent classifier — regex-first to keep latency / cost at zero
 * for the 95% of cases we recognize. Returns one of:
 *   definition | how_to | troubleshoot | decision | reference
 * Theory contract is used only for `definition` and `reference`. All
 * others trigger PRACTICAL_CONTRACT, playbook retrieval, and action chips.
 */
type Intent = "definition" | "how_to" | "troubleshoot" | "decision" | "reference";

const INTENT_RULES: Array<{ intent: Intent; pattern: RegExp }> = [
  {
    intent: "troubleshoot",
    pattern:
      /\b(stuck|blocked|broken|not working|fail(ed|ing)?|error|bug|help|can't|cannot|won't|doesn't|debug|fix)\b/i,
  },
  {
    intent: "decision",
    pattern:
      /\b(should i|which (one|should)|vs\.?\b|versus|better|recommend|choose|decide|trade.?off)\b/i,
  },
  {
    intent: "how_to",
    pattern:
      /\b(how (do|to|can|should|would)|steps?\s+to|guide (to|for)|walk me through|run a|conduct a|facilitate|prepare|write a|draft|create a|build a|set up|next step|what (do|should) i)\b/i,
  },
  {
    intent: "reference",
    pattern:
      /\b(list (of|all)|what are the|show me (all|the)|where (is|are)|find (me|the)|where can i)\b/i,
  },
  {
    intent: "definition",
    pattern: /\b(what is|what's|define|definition|meaning of|who is|explain (the|what))\b/i,
  },
];

function classifyIntent(userMessage: string): Intent {
  for (const r of INTENT_RULES) if (r.pattern.test(userMessage)) return r.intent;
  // Default: treat as how_to so we lean practical, not theoretical.
  return "how_to";
}

function isOperationalIntent(i: Intent): boolean {
  return i === "how_to" || i === "troubleshoot" || i === "decision";
}

/**
 * Stage-1 router: an OpenRouter/DeepSeek (FLEETY_LLM_MODEL) forced tool call returning
 * structured intent. Runs in parallel with embedding so it adds zero serial latency.
 * Silently falls back to regex (classifyIntent) on any failure. The web-search
 * decision fields are vestigial — web search was removed (D-04) and is ignored.
 */
type RouterDecision = {
  intent: Intent;
  needsWeb: boolean;
  webQuery: string | null;
  outOfScope: boolean;
};
async function routeWithModel(
  userMessage: string,
  requestId: string,
  trace?: FleetyTrace | null
): Promise<RouterDecision | null> {
  const apiKey = Deno.env.get("LLM_API_KEY");
  if (!apiKey) return null;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const resp = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        model: FLEETY_ROUTER_MODEL, // stage-1 classification → cheap/fast flash (not v4-pro)
        temperature: FLEETY_LLM_TEMPERATURE,
        seed: FLEETY_LLM_SEED,
        ...(OPENROUTER_PROVIDER ? { provider: OPENROUTER_PROVIDER } : {}),
        messages: [
          {
            role: "system",
            content:
              "You route questions for Fleety, Tech Fleet's assistant. Fleety ONLY helps with " +
              "Tech Fleet and members' professional growth within it (the Skills & Practices " +
              "Framework — workshops, milestones, deliverables, Team Practices, skills, roles, " +
              "career transitions — plus onboarding and the community). Reply only via the route " +
              "tool. Set off_topic=true ONLY when the message is clearly NOT about Tech Fleet or " +
              "professional growth (e.g. general coding help, other companies, medical/legal/" +
              "financial/personal topics, jokes, role-play). When unsure, set off_topic=false.",
          },
          { role: "user", content: userMessage.slice(0, 1000) },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "route",
              description: "Classify intent, topic scope, and whether web search is needed.",
              parameters: {
                type: "object",
                properties: {
                  intent: {
                    type: "string",
                    enum: ["definition", "how_to", "troubleshoot", "decision", "reference"],
                  },
                  off_topic: {
                    type: "boolean",
                    description:
                      "True ONLY if the message is clearly not about Tech Fleet or the member's professional growth. When unsure, false.",
                  },
                  needs_web: {
                    type: "boolean",
                    description:
                      "True only if the answer requires fresh external info (current events, prices, news, library API specifics) AND can't be answered from internal training framework knowledge.",
                  },
                  web_query: {
                    type: "string",
                    description: "Concise search query (3-8 words). Empty if needs_web is false.",
                  },
                },
                required: ["intent", "off_topic", "needs_web", "web_query"],
                additionalProperties: false,
              },
            },
          },
        ],
        tool_choice: { type: "function", function: { name: "route" } },
      }),
    });
    clearTimeout(timeout);
    if (!resp.ok) return null;
    const data = await resp.json();
    const args = data?.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments;
    if (!args) return null;
    const parsed = JSON.parse(args);
    const decision: RouterDecision = {
      intent: parsed.intent as Intent,
      needsWeb: !!parsed.needs_web,
      webQuery: parsed.web_query || null,
      outOfScope: !!parsed.off_topic,
    };
    // Braintrust: the router is a real, billable LLM call whose usage + intent
    // decision are first-class eval signal (today discarded). Fail-open; the span
    // helpers no-op when tracing is disabled.
    if (trace) {
      const span = trace.llmSpan("router", userMessage.slice(0, 1000), {
        model: FLEETY_ROUTER_MODEL,
      });
      span.log({ output: decision, metrics: parseUsage(data?.usage) });
      span.end();
    }
    return decision;
  } catch (e) {
    console.warn(`[${requestId}] router model failed:`, e instanceof Error ? e.message : e);
    return null;
  }
}

// D-04: the web-search helper functions were removed. Fleety answers
// exclusively from Tech Fleet's own knowledge sources.

serve(
  withAuditWrapper("techfleet-chat", async (req, ctx) => {
    if (req.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // WAF: rate-limit / oversize / scanner / SQLi protection. Logged to
    // security_events for the weekly admin digest.
    const blocked = await applyWaf(req, "techfleet-chat");
    if (blocked) return blocked;

    // WSTG-CONF-06: Only allow POST
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json", Allow: "POST, OPTIONS" },
      });
    }

    const requestId = crypto.randomUUID().substring(0, 8);
    log.info("handler", `Chat request received [${requestId}]`, { requestId });

    // Braintrust observability (ADR-0073). Declared out here so the handler's
    // catch/finally can finalise the turn's trace on every exit. `trace` is created
    // only after the auth + validation + quota gauntlet (below), so a started trace
    // is always reachable by a flush point. `streamedHandoff` means the streamed
    // path has taken ownership of finishing the trace in its stream-completion hook.
    let trace: FleetyTrace | null = null;
    let streamedHandoff = false;

    try {
      // ── WSTG-ATHZ-01: auth — an end-user JWT OR a trusted internal caller ──
      // Fleety 2.1: a server-to-server caller (the Discord /fleety adapter) reaches
      // this SAME 2.0 brain with a shared secret (x-fleety-internal) instead of an
      // end-user JWT. Internal turns still pass the global system rate-limit +
      // cost-guard below; only the per-USER soft quota is skipped (there is no end
      // user — the turn is billed to a synthetic system id, no personal context).
      const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
      const authHeader = req.headers.get("authorization");
      // Constant-time, fail-closed trusted-caller check (see _shared/internal-auth.ts + its tests).
      const internalHeader = req.headers.get("x-fleety-internal");
      const isInternal = isTrustedInternal(Deno.env.get("FLEETY_INTERNAL_SECRET"), internalHeader);
      if (internalHeader && !isInternal) {
        log.warn(
          "auth",
          `x-fleety-internal presented but rejected (unset/short/mismatch) [${requestId}]`,
          { requestId }
        );
      }
      // Synthetic, non-personal id for internal turns (stable, never an auth.users row).
      const INTERNAL_SYSTEM_USER_ID = "00000000-0000-4000-8000-0000000d15c0";

      let user: { id: string; email?: string };
      if (isInternal) {
        user = { id: INTERNAL_SYSTEM_USER_ID };
        log.info("auth", `Trusted internal caller [${requestId}]`, { requestId });
      } else {
        if (!authHeader?.startsWith("Bearer ")) {
          return new Response(JSON.stringify({ error: "Authentication required" }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        const SUPABASE_ANON_KEY =
          Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY")!;
        const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          global: { headers: { Authorization: authHeader } },
        });
        const {
          data: { user: authedUser },
          error: authError,
        } = await authClient.auth.getUser();
        if (authError || !authedUser) {
          log.warn("auth", `Authentication failed [${requestId}]`, { requestId });
          return new Response(JSON.stringify({ error: "Invalid or expired token" }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        user = authedUser;
        log.info("auth", `Authenticated user [${requestId}]`, { requestId, userId: user.id });
      }

      // ── Payload size check ────────────────────────────────────────────
      const contentLength = parseInt(req.headers.get("content-length") || "0", 10);
      if (contentLength > MAX_BODY_BYTES) {
        log.warn("handler", `Request body too large [${requestId}]: ${contentLength} bytes`, {
          requestId,
          contentLength,
        });
        return new Response(JSON.stringify({ error: "Request body too large" }), {
          status: 413,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const _rawChat = await req.json().catch(() => ({}));
      const _parsedChat = ChatBodySchema.safeParse(_rawChat);
      if (!_parsedChat.success) {
        return new Response(JSON.stringify({ error: "Invalid request body" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { messages, conversation_id, client_path, mode, attachment } = _parsedChat.data as {
        messages?: any[];
        conversation_id?: string;
        client_path?: string;
        mode?: "chat" | "review" | "plan";
        attachment?: { filename?: string; text: string };
      };
      const chatMode: "chat" | "review" | "plan" = mode ?? "chat";
      const safeClientPath =
        typeof client_path === "string"
          ? client_path.replace(/[^A-Za-z0-9/_\-?=&.]/g, "").slice(0, 200)
          : "";

      if (!Array.isArray(messages) || messages.length === 0) {
        return new Response(JSON.stringify({ error: "messages must be a non-empty array" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (messages.length > MAX_MESSAGES) {
        log.warn("handler", `Too many messages [${requestId}]: ${messages.length}`, { requestId });
        return new Response(
          JSON.stringify({ error: `Maximum ${MAX_MESSAGES} messages allowed per request` }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const validRoles = new Set(["user", "assistant", "system"]);
      for (const msg of messages) {
        if (!msg.role || !validRoles.has(msg.role)) {
          return new Response(JSON.stringify({ error: "Invalid message role" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        if (typeof msg.content !== "string" || msg.content.length > MAX_MESSAGE_LENGTH) {
          return new Response(
            JSON.stringify({
              error: `Message content must be a string under ${MAX_MESSAGE_LENGTH} characters`,
            }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
      }

      // ── OWASP AI: Prompt injection detection ──────────────────────────
      const lastUserMessage =
        messages.filter((m: { role: string }) => m.role === "user").pop()?.content || "";

      // Content-safety hard gate (owner rule): Fleety NEVER converses on rude, hateful,
      // harassing, or sexually-explicit input. Refuse outright — no retrieval, no LLM call,
      // no persisted turn — with a firm-but-kind boundary that keeps the door open.
      if (hasInappropriateContent(lastUserMessage)) {
        log.warn("content-safety", `inappropriate input refused, no LLM call [${requestId}]`, {
          requestId,
          userId: user.id,
        });
        const boundary =
          "I want to keep things respectful here, so I can't help with that. I'm your guide for Tech Fleet and your professional growth — ask me about workshops, milestones, Team Practices, or your career path and I'm glad to help.";
        return new Response(buildCacheSSEStream(boundary), {
          headers: {
            ...corsHeaders,
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "X-Fleety-Refused": "inappropriate",
          },
        });
      }

      if (hasPromptInjection(lastUserMessage)) {
        log.warn("prompt-injection", `Potential prompt injection detected [${requestId}]`, {
          requestId,
          userId: user.id,
          snippet: lastUserMessage.substring(0, 80),
        });
        // Don't block — but add a defense instruction to the system prompt
        // This is the "defense in depth" approach recommended by OWASP AI Exchange
      }

      // Strip any injected system-role messages from user input
      const sanitizedMessages = messages.filter((m: { role: string }) => m.role !== "system");

      log.info("chat", `Processing ${sanitizedMessages.length} messages [${requestId}]`, {
        requestId,
        messageCount: sanitizedMessages.length,
        lastUserMessage: lastUserMessage.substring(0, 100),
      });

      const LLM_API_KEY = Deno.env.get("LLM_API_KEY");
      if (!LLM_API_KEY) {
        log.error("config", `LLM_API_KEY is not configured [${requestId}]`, { requestId });
        return new Response(JSON.stringify({ error: "AI service is not configured" }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
      const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

      // ── L1: Per-user soft quota (Cost Plan v2) ────────────────────────
      // Caps abusive/runaway usage at 30 turns/day and 150 turns/month so a
      // viral spike from a tiny number of power users can't blow the AI
      // budget. Friendly, helpful redirect — never a dead end.
      // Fleety 2.1: internal callers have no end user to meter, so the per-USER
      // quota is skipped; the global system rate-limit + cost-guard below still bind them.
      if (!isInternal)
        try {
          const { data: q, error: qErr } = await supabase.rpc("check_fleety_user_quota", {
            _user_id: user.id,
          });
          const row = Array.isArray(q) ? q[0] : q;
          if (!qErr && row && row.allowed === false) {
            log.info("quota", `User quota reached [${requestId}] reason=${row.reason}`, {
              requestId,
              userId: user.id,
              reason: row.reason,
              dailyUsed: row.daily_used,
              monthlyUsed: row.monthly_used,
            });
            const friendly =
              row.reason === "monthly_cap"
                ? "You've reached your Fleety chat limit for this month. Try the search bar at the top, browse the Knowledge Base, or book office hours — and I'll be back next month."
                : "You've hit today's Fleety chat limit. Try the search bar at the top, browse the Knowledge Base, or book office hours — I'll reset overnight.";
            return new Response(
              JSON.stringify({
                error: friendly,
                quota: {
                  reason: row.reason,
                  daily_used: row.daily_used,
                  daily_limit: row.daily_limit,
                  monthly_used: row.monthly_used,
                  monthly_limit: row.monthly_limit,
                },
              }),
              {
                status: 429,
                headers: {
                  ...corsHeaders,
                  "Content-Type": "application/json",
                  "Retry-After": row.reason === "daily_cap" ? "3600" : "86400",
                },
              }
            );
          }
        } catch (e) {
          log.warn(
            "quota",
            `quota check failed open [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
            { requestId }
          );
        }

      // ── Server-side shared chatbot rate limiting (WSTG-BUSL-05) ────────
      const { data: rateLimitResult, error: rateLimitError } = await supabase.rpc(
        "check_chat_system_rate_limit"
      );

      if (rateLimitError) {
        log.error(
          "rate-limit",
          `Chat rate-limit check failed open [${requestId}]: ${rateLimitError.message}`,
          {
            requestId,
            userId: user.id,
          },
          rateLimitError
        );
      }

      if (rateLimitResult && !rateLimitResult.allowed) {
        log.warn("rate-limit", `System chat rate limit exceeded [${requestId}]`, {
          requestId,
          userId: user.id,
          retryAfter: rateLimitResult.retry_after,
          limit: rateLimitResult.limit,
        });
        return new Response(
          JSON.stringify({
            error:
              "Too many chat requests across the system. Please try again after the hourly reset.",
          }),
          {
            status: 429,
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
              "Retry-After": String(rateLimitResult.retry_after || 3600),
            },
          }
        );
      }

      // ── Cost guard step (Cost Plan v2 §7) ─────────────────────────────
      // Cheap RPC; never blocks. Returns 'none' | 'soft' | 'medium' | 'hard'.
      let costGuardStep: "none" | "soft" | "medium" | "hard" = "none";
      try {
        const { data: gs } = await supabase.rpc("fleety_cost_guard_step");
        if (typeof gs === "string" && ["none", "soft", "medium", "hard"].includes(gs)) {
          costGuardStep = gs as "none" | "soft" | "medium" | "hard";
        }
      } catch (_) {
        /* fail-open */
      }

      // ── Audience detection (needed by every cache key) ────────────────
      let audience: "member" | "teacher" | "admin" = "member";
      try {
        const { data: roles } = await supabase
          .from("user_roles")
          .select("role")
          .eq("user_id", user.id);
        const set = new Set((roles ?? []).map((r: { role: string }) => r.role));
        if (set.has("admin")) audience = "admin";
        else if (set.has("teacher")) audience = "teacher";
      } catch (_) {
        /* default member */
      }

      // ── In-chat material review (SSRF-guarded) ────────────────────────
      // If the member shared an allow-listed link (Figma / Tech Fleet), fetch it (bounded,
      // no-redirect) and add it to the prompt as UNTRUSTED DATA so Fleety can review + discuss
      // it against the SPF, right here in the chat. Presence of material BYPASSES the L2/L3/
      // canned caches (the answer depends on live, member-specific content) and counts as
      // grounding (so a "review my Figma" turn is never refused as off-topic).
      // Thread-aware (capability-denial fix): scan recent user turns, not just the latest, so a
      // board shared earlier in THIS conversation is re-read on a follow-up ("now evaluate the
      // columns") instead of vanishing — the evaporation that made the model wrongly deny Figma.
      const materialUrls = extractRecentAllowedUrls(sanitizedMessages, 2);
      // 2.2-F: an uploaded file's extracted text (from fleety-extract) is material too — it makes
      // the turn a review of the member's own work, exactly like a shared link.
      const attachmentText =
        attachment && typeof attachment.text === "string"
          ? attachment.text.slice(0, 40_000).trim()
          : "";
      const hasAttachment = attachmentText.length > 0;
      const attachmentName =
        typeof attachment?.filename === "string"
          ? attachment.filename.replace(/[\x00-\x1F\x7F<>]/g, "").slice(0, 120) || "upload"
          : "uploaded file";
      const hasMaterial = materialUrls.length > 0 || hasAttachment;
      let materialContext = "";
      // Did any shared item yield REAL readable text this turn? Gates the capability-denial
      // backstop below (a turn with material in hand must never tell the member it can't read it).
      let materialWasReadable = false;
      if (hasMaterial) {
        const parts: string[] = [];
        // Track whether ANY shared item yielded REAL readable text. If nothing did, we must NOT
        // ask the model to "review" — with no content it would fabricate a review (the FigJam
        // hallucination incident: a member sent only a link the token can't access, the fetch
        // failed, and the model invented an entire deliverable critique from thin air).
        let gotAnyText = false;
        // Track WHY nothing was readable so the frame can give the HONEST remedy. A dead Figma token
        // (tal-9000) is on OUR end; any other failure (SSRF-blocked, board-not-shared, empty) is not.
        let figmaAuthFailed = false;
        let otherFailure = false;
        for (const url of materialUrls) {
          try {
            const text = (await fetchMaterialText(url)).slice(0, 40_000);
            if (text) {
              gotAnyText = true;
              parts.push(`--- Shared link: ${url} ---\n${text}`);
            } else {
              otherFailure = true;
              parts.push(
                `--- Shared link: ${url} (opened, but no readable text could be extracted) ---`
              );
            }
          } catch (e) {
            // Our Figma token is dead (tal-9000) — distinct from a board the member didn't share
            // (403/404 → the generic note below, which steers them to fix sharing). Flag it so we
            // alert ops once and tell the member honestly it's on our end — never blame their sharing.
            if (e instanceof FigmaAuthError) {
              figmaAuthFailed = true;
              parts.push(`--- Shared link: ${url} (${FIGMA_AUTH_FAILURE_NOTE}) ---`);
              log.error("material", `figma token rejected [${requestId}]`, {
                requestId,
                status: e.status,
              });
            } else {
              // Surface our own safe, user-facing Figma guidance verbatim (e.g. "reading Figma isn't
              // enabled — paste the content" or "share the board with the integration"); collapse
              // everything else to a generic reason so no internals leak.
              otherFailure = true;
              const msg = e instanceof Error ? e.message : "";
              const why = /^SSRF:/.test(msg)
                ? "not an allowed source"
                : /^figma:/.test(msg)
                  ? msg.replace(/^figma:\s*/, "")
                  : "could not be opened";
              parts.push(`--- Shared link: ${url} (${why}) ---`);
              log.warn("material", `material fetch failed [${requestId}]`, { requestId });
            }
          }
        }
        if (hasAttachment) {
          gotAnyText = true;
          parts.push(`--- Uploaded file: ${attachmentName} ---\n${attachmentText}`);
          log.info("material", `reviewing uploaded file [${requestId}]`, { requestId });
        }

        // A dead token must be LOUD: fire ONE ops alert so ops learns the token died the moment a
        // member is affected (record_event → ops_events; best-effort, never breaks the turn).
        if (figmaAuthFailed) {
          await emitFigmaTokenAlert(supabase, { surface: "techfleet-chat", requestId });
        }
        // Steer to the honest "it's on our end" remedy ONLY when the dead token is the SOLE reason
        // nothing was readable — otherwise the generic note (sharing guidance) still applies.
        materialContext = frameMaterialContext(parts, gotAnyText, {
          ourSideFigmaOutage: figmaAuthFailed && !gotAnyText && !otherFailure,
        });
        materialWasReadable = gotAnyText;
        if (!gotAnyText) {
          log.warn("material", `no readable material — anti-fabrication guard [${requestId}]`, {
            requestId,
          });
        }
      }

      // ── L2: exact-match response cache ────────────────────────────────
      // A VERBATIM repeat of a prior question is served with zero Groq call and,
      // unlike the semantic cache (L3), WITHOUT depending on the embedding — so
      // it still hits when the embedding provider is degraded. Same normalized
      // hash + kb_version scoping as the store, so it only returns a current,
      // grounded answer. Runs in parallel with embed+router (no added latency).
      const exactHash = await sha256Hex(`${audience}|${lastUserMessage.trim().toLowerCase()}`);

      // Open the Braintrust turn trace here (ADR-0073): after the auth/validation/quota
      // gauntlet, before the router, so it wraps the router span and every exit. No-op
      // when disabled. See _shared/observability/braintrust.ts for what is recorded.
      trace = startFleetyTrace({
        fn: "techfleet-chat",
        traceId: ctx.traceId,
        userId: user.id,
        caller: isInternal ? "internal" : "member",
        question: lastUserMessage,
        metadata: { audience },
        onError: (message, err) =>
          void auditEdgeEvent(supabase, {
            fn: "techfleet-chat",
            event: "fleety_braintrust_flush_failed",
            recordId: requestId,
            userId: user.id,
            severity: "warn",
            errorMessage: `${message}: ${err instanceof Error ? err.message : String(err)}`,
          }),
      });

      // Stage-1 router + query embedding + L2 exact-cache lookup, all in parallel.
      const [queryEmbedding, routerDecision, exactHit] = await Promise.all([
        embedQuery(lastUserMessage, requestId),
        routeWithModel(lastUserMessage, requestId, trace),
        supabase.rpc("fleety_cache_lookup", { _query_hash: exactHash, _audience: audience }).then(
          ({ data }: { data: unknown }) => {
            const row = Array.isArray(data) ? data[0] : data;
            const md = (row as { response_md?: unknown } | null)?.response_md;
            return row && typeof md === "string" && md.length > 10
              ? (row as { response_md: string; tier?: string })
              : null;
          },
          () => null
        ),
      ]);
      const haveEmbeddings = !!queryEmbedding;

      // ── L2 exact-cache HIT: replay immediately (works even if embeddings failed).
      // Skipped when the member shared material — that answer is content-specific, not cacheable.
      if (exactHit && !hasMaterial && chatMode === "chat") {
        let cacheTurnId: string | null = null;
        try {
          const { data: sig } = await supabase
            .from("fleety_turn_signals")
            .insert({
              conversation_id: conversation_id ?? null,
              user_id: user.id,
              user_query: lastUserMessage.slice(0, 2000),
              audience,
              kb_hit_count: 0,
              framework_hit_count: 0,
              web_hit_count: 0,
              intent: routerDecision?.intent ?? "definition",
              prompt_version: "cache-hit-exact",
            })
            .select("id")
            .single();
          cacheTurnId = sig?.id ?? null;
        } catch (_) {
          /* ok */
        }
        // fleety_cache_lookup already incremented hits; just record cost.
        supabase
          .rpc("fleety_record_cost", {
            _model: "cache",
            _tier: exactHit.tier ?? "B",
            _tokens_in: 0,
            _tokens_out: 0,
            _est_usd: 0.00005,
            _cache_hit: true,
            _canned_hit: false,
          })
          .then(
            () => {},
            () => {}
          );
        log.info("cache", `L2 exact cache HIT [${requestId}]`, { requestId });
        const headers: Record<string, string> = {
          ...corsHeaders,
          "Access-Control-Expose-Headers": "X-Fleety-Turn-Id, X-Fleety-Cache, X-Fleety-Intent",
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Fleety-Cache": "hit-exact",
          "X-Fleety-Intent": routerDecision?.intent ?? "definition",
        };
        if (cacheTurnId) headers["X-Fleety-Turn-Id"] = cacheTurnId;
        return new Response(buildCacheSSEStream(exactHit.response_md), { headers });
      }

      // ── L3: Semantic response cache (Cost Plan v2) ───────────────────
      // If we have embeddings and a near-duplicate question was answered for
      // this audience+kb_version (permanent cache — no time expiry), replay the
      // stored markdown as a synthetic SSE stream — zero AI gateway call.
      // (An exact verbatim repeat was already handled by the L2 cache above.)
      // Skipped when the member shared material — the review depends on live content.
      if (haveEmbeddings && !hasMaterial && chatMode === "chat") {
        try {
          const { data: hit } = await supabase.rpc("fleety_cache_semantic_lookup", {
            _query_embedding: vecLiteral(queryEmbedding!) as unknown as number[],
            _audience: audience,
            _max_distance: costGuardStep === "none" ? 0.05 : 0.08,
          });
          const cached = Array.isArray(hit) ? hit[0] : hit;
          if (cached && typeof cached.response_md === "string" && cached.response_md.length > 10) {
            // Record a turn signal so admin dashboards still see the volume.
            let cacheTurnId: string | null = null;
            try {
              const { data: sig } = await supabase
                .from("fleety_turn_signals")
                .insert({
                  conversation_id: conversation_id ?? null,
                  user_id: user.id,
                  user_query: lastUserMessage.slice(0, 2000),
                  audience,
                  kb_hit_count: 0,
                  framework_hit_count: 0,
                  web_hit_count: 0,
                  intent: routerDecision?.intent ?? "definition",
                  prompt_version: "cache-hit",
                })
                .select("id")
                .single();
              cacheTurnId = sig?.id ?? null;
            } catch (_) {
              /* ok */
            }

            // Bump hit count + cost counter (near-zero $, but track it)
            supabase
              .rpc("fleety_cache_record_hit", {
                _query_hash: cached.query_hash,
                _turn_id: cacheTurnId,
              })
              .then(
                () => {},
                () => {}
              );
            supabase
              .rpc("fleety_record_cost", {
                _model: "cache",
                _tier: cached.tier ?? "B",
                _tokens_in: 0,
                _tokens_out: 0,
                _est_usd: 0.00005,
                _cache_hit: true,
                _canned_hit: false,
              })
              .then(
                () => {},
                () => {}
              );

            log.info(
              "cache",
              `L3 cache HIT [${requestId}] hash=${String(cached.query_hash).slice(0, 8)} sim=${cached.similarity?.toFixed?.(3) ?? "?"}`,
              { requestId }
            );

            const headers: Record<string, string> = {
              ...corsHeaders,
              "Access-Control-Expose-Headers": "X-Fleety-Turn-Id, X-Fleety-Cache, X-Fleety-Intent",
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
              "X-Fleety-Cache": "hit",
              "X-Fleety-Intent": routerDecision?.intent ?? "definition",
            };
            if (cacheTurnId) headers["X-Fleety-Turn-Id"] = cacheTurnId;

            return new Response(buildCacheSSEStream(cached.response_md), { headers });
          }
        } catch (e) {
          log.warn(
            "cache",
            `L3 cache lookup failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
            { requestId }
          );
        }
      }

      // Load knowledge base via semantic top-K. (Web search removed — D-04.)

      // Lean RAG (Cost Plan v2 §5): tighter KB context. Was 12×2000/60000.
      // Quality preserved by semantic top-K + framework graph + few-shot still
      // injected below. Long/complex turns get extra room via Tier C in Phase 2.
      // Cost guard tightens RAG budget: soft 6→5, medium 6→4, hard 6→3.
      const KB_TOPK =
        costGuardStep === "hard"
          ? 3
          : costGuardStep === "medium"
            ? 4
            : costGuardStep === "soft"
              ? 5
              : 6;
      const PER_KB_CHARS = costGuardStep === "none" ? 1_200 : 900;
      const MAX_KB_CONTEXT_CHARS = costGuardStep === "none" ? 18_000 : 12_000;

      type KbHit = { title: string; url: string; content: string };
      let kbHits: KbHit[] = [];

      if (haveEmbeddings) {
        try {
          const { data, error } = await supabase.rpc("fleety_kb_semantic_search", {
            p_query_embedding: vecLiteral(queryEmbedding!) as unknown as number[],
            p_limit: KB_TOPK,
          });
          if (error) throw error;
          kbHits = (data ?? []) as KbHit[];
        } catch (e) {
          log.warn(
            "kb",
            `semantic KB failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
            { requestId }
          );
        }
      }

      // UC-22 (2.2-D): lexical fallback removes the query-embedding single point of failure.
      // If the query embedding was unavailable (embedding-provider outage / free-tier 429 quota) OR
      // semantic search returned nothing, fall back to a full-text search over the SAME
      // knowledge_base — no embedding needed — so Fleety never goes blind to the entire corpus
      // (skills, practices, careers) because of one live API call.
      let kbRetrievalMode: "semantic" | "lexical" | "none" = kbHits.length ? "semantic" : "none";
      if (kbHits.length === 0) {
        try {
          const { data, error } = await supabase.rpc("fleety_kb_lexical_search", {
            p_query: lastUserMessage.slice(0, 1000),
            p_limit: KB_TOPK,
          });
          if (error) throw error;
          const lexHits = (data ?? []) as KbHit[];
          if (lexHits.length) {
            kbHits = lexHits;
            kbRetrievalMode = "lexical";
          }
        } catch (e) {
          log.warn(
            "kb",
            `lexical KB fallback failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
            { requestId }
          );
        }
      }
      // True when the semantic channel was unavailable this turn (embedding down/quota) — surfaced
      // for observability so an outage never silently reads as "the data doesn't exist".
      const embeddingDegraded = !haveEmbeddings;

      // D-04: web search removed. webResult kept as an empty shape so downstream
      // logging and turn-signal counts stay valid without further edits.
      const webResult: { context: string; sources: { title: string; url: string }[] } = {
        context: "",
        sources: [],
      };

      log.info(
        "kb",
        `Using ${kbHits.length} KB entries [${requestId}] (retrieval=${kbRetrievalMode}, embeddingDegraded=${embeddingDegraded})`,
        { requestId }
      );
      if (embeddingDegraded) {
        log.warn(
          "kb",
          `retrieval degraded to ${kbRetrievalMode} (embedding unavailable) [${requestId}]`,
          { requestId }
        );
      }

      let knowledgeContext = "";
      if (kbHits.length > 0) {
        for (const entry of kbHits) {
          const cap = PER_KB_CHARS;
          const truncated =
            entry.content.length > cap
              ? entry.content.substring(0, cap) + "...[truncated]"
              : entry.content;
          const block = `\n---\nSOURCE: ${entry.title} (${entry.url})\n${truncated}\n`;
          if (knowledgeContext.length + block.length > MAX_KB_CONTEXT_CHARS) break;
          knowledgeContext += block;
        }
      }
      // UC-04: no fake "knowledge base is being set up" text. When retrieval
      // genuinely returned nothing, knowledgeContext stays "" and the honesty
      // directive is injected below once all context sources are known.

      // ── A4: goal-ranked, rich-metadata, 2-hop framework graph injection ──
      // Replaces the old names-only, arbitrary-first-12 neighbor dump. We anchor on the user's
      // current question, then ask fw_graph_context for each anchor's most goal-relevant
      // neighbors (ranked in-DB against the *conversation* goal), WITH each node's teaching
      // metadata, and expand the strongest neighbors one hop further ("the thing that explains
      // the thing"). Fleety gets a mentor's map anchored to the goal, not a firehose. The graph
      // now reads SPF through framework_entity_v; ids match the neighbor graph (2026-08 fix).
      let frameworkContext = "";
      const A4_ANCHORS = 6; // top search hits to anchor on
      // hop-1 CEILING: the RPC applies a per-object-type cap map (full context awareness), with the
      // "answer" types (deliverable/activity/workshop/duty) set to 100% coverage. This ceiling sits
      // above every per-type cap so the RPC policy governs. hop-2 keeps a small ceiling (bounded).
      const A4_PER_DIR = 100;
      const A4_HOP2_NODES = 3; // how many top-scored neighbors get a 2-hop expansion
      const A4_HOP2_PER_DIR = 4;
      // Full per-type context (answer types at 100% coverage) fits comfortably: a hub milestone is
      // ~160 neighbors x ~300 bytes ~= 50 KB. 64 KB budget covers it; v4-pro's 131k context affords it.
      const MAX_FRAMEWORK_CONTEXT_BYTES = 64_000;

      // A3 / Miss-2 fix: the "Where to learn more" links were ranked by raw KB-retrieval order, so a
      // tangential handbook chunk (e.g. the Requirements milestone) could top the list for a Discovery
      // question. Collect the SPF entity-page URLs of the entities Fleety actually anchored on + the
      // neighbors it was shown, and prioritize THOSE in X-Fleety-Sources ahead of KB prose links.
      // Built from real entity (type, slug) — never invented (C1-safe).
      const SPF_EXPLORE_BASE =
        "https://techfleetworks.github.io/skills-and-practices-framework/explore";
      const spfPageUrl = (type?: string, slug?: string): string | null =>
        type && slug ? `${SPF_EXPLORE_BASE}/?e=${encodeURIComponent(type)}#item/${slug}` : null;
      const graphSourceUrls: string[] = [];

      type FwNode = {
        type?: string;
        id?: string;
        slug?: string;
        name?: string;
        description?: string | null;
        data?: Record<string, unknown>;
      };
      type FwNeighbor = FwNode & { dir?: string; rel?: string; score?: number };
      type FwAnchorCtx = { anchor?: FwNode; neighbors?: FwNeighbor[] };

      try {
        // Anchors come from the PRECISE current question (best exact match); ranking uses the
        // recent CONVERSATION as the goal, so "what about interviews?" stays anchored to the
        // thread's intent (e.g. becoming a UX researcher), per owner spec.
        // A2: anchor search uses the RAW question (search_framework's tsquery ANDs terms, so an
        // expanded query would match nothing; trigram already finds the anchors). The RANKING goal
        // is expanded with SPF synonyms so lexically-different but central entities (e.g.
        // "research-plan" for a "discovery" question) rank up — fw_graph_context OR-matches the terms.
        const searchQuery = lastUserMessage.slice(0, 500);
        const goalQuery = expandQuery(
          (
            messages
              .filter((m: { role: string; content?: string }) => m.role === "user")
              .slice(-3)
              .map((m: { content?: string }) => (m.content || "").trim())
              .filter(Boolean)
              .join("  ") || lastUserMessage
          ).slice(0, 800)
        );

        const { data: hits, error: searchErr } = await supabase.rpc("search_framework", {
          p_query: searchQuery,
          p_limit: A4_ANCHORS,
        });
        if (searchErr) {
          log.warn("framework", `search_framework failed [${requestId}]: ${searchErr.message}`, {
            requestId,
          });
        }
        const anchors = (Array.isArray(hits) ? hits : []) as Array<{
          entity_type: string;
          id: string;
          name: string;
          slug: string;
        }>;

        if (anchors.length > 0) {
          const { data: ctx1data, error: ctxErr } = await supabase.rpc("fw_graph_context", {
            p_query: goalQuery,
            p_anchors: anchors.map((a) => ({ type: a.entity_type, id: a.id })),
            p_per_dir: A4_PER_DIR,
          });
          if (ctxErr) {
            log.warn(
              "framework",
              `fw_graph_context (hop1) failed [${requestId}]: ${ctxErr.message}`,
              { requestId }
            );
          }
          const ctx1 = (ctx1data ?? {}) as Record<string, FwAnchorCtx>;

          // Pick the globally top-scored, de-duplicated neighbors for ONE 2-hop expansion
          // (skip nodes that are already anchors — they're covered at hop 1).
          const flat: FwNeighbor[] = [];
          for (const k of Object.keys(ctx1)) for (const n of ctx1[k].neighbors ?? []) flat.push(n);
          const anchorKeys = new Set(anchors.map((a) => `${a.entity_type}:${a.id}`));
          const seen2 = new Set<string>();
          const hop2Anchors = flat
            .slice()
            .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
            .filter((n) => {
              const key = `${n.type}:${n.id}`;
              if (!n.type || !n.id || seen2.has(key) || anchorKeys.has(key)) return false;
              seen2.add(key);
              return true;
            })
            .slice(0, A4_HOP2_NODES)
            .map((n) => ({ type: n.type as string, id: n.id as string }));

          let ctx2: Record<string, FwAnchorCtx> = {};
          if (hop2Anchors.length > 0) {
            const { data: ctx2data } = await supabase.rpc("fw_graph_context", {
              p_query: goalQuery,
              p_anchors: hop2Anchors,
              p_per_dir: A4_HOP2_PER_DIR,
            });
            ctx2 = (ctx2data ?? {}) as Record<string, FwAnchorCtx>;
          }

          // ── Authored relationship MEANINGS (data-types table) ──────────────
          // The SPF's data_type rows carry a plain-English "Relationship to <X>" definition for every
          // OTHER type — the framework author's own meaning of each type-pair. Inject the meaning for
          // each (anchor type ↔ neighbor type) pair present, so Fleety mentors on WHAT the relationship
          // means (grounded, covers the whole type matrix), not just which objects connect.
          const ENTITY_DT: Record<string, { slug: string; col: string }> = {
            skill: { slug: "skills", col: "Relationship to Skills" },
            job_function: { slug: "job-function", col: "Relationship to Job Functions" },
            specialization: {
              slug: "job-specialization",
              col: "Relationship to Job Specializations",
            },
            practice: { slug: "practices", col: "Relationship to Practices" },
            duty: { slug: "duty", col: "Relationship to Duties" },
            stakeholder: { slug: "stakeholder", col: "Relationship to Stakeholders" },
            project_milestone: { slug: "milestone", col: "Relationship to Milestones" },
            tool: { slug: "tool", col: "Relationship to Tools" },
            activity: { slug: "activity", col: "Relationship to Activities" },
            deliverable: { slug: "deliverable", col: "Relationship to Deliverables" },
            project_type: { slug: "project", col: "Relationship to Projects" },
            company_type: { slug: "company-type", col: "Relationship to Company Types" },
            methodology: { slug: "methodology", col: "Relationship to Methodologies" },
            job_industry: { slug: "job-industry", col: "Relationship to Job Industries" },
            workshop: { slug: "workshop", col: "Relationship to Workshops" },
          };
          const dtData: Record<string, Record<string, unknown>> = {};
          try {
            const { data: dts } = await supabase
              .from("spf_entity")
              .select("slug, data")
              .eq("entity_type", "data_type");
            for (const row of (dts ?? []) as Array<{ slug: string; data: Record<string, unknown> }>)
              dtData[row.slug] = row.data ?? {};
          } catch (_e) {
            /* meanings are additive; a fetch failure just omits them */
          }
          const relMeaning = (aType?: string, nType?: string): string => {
            const a = ENTITY_DT[aType ?? ""];
            const n = ENTITY_DT[nType ?? ""];
            if (!a || !n) return "";
            const v = dtData[a.slug]?.[n.col];
            return typeof v === "string" ? v.trim() : "";
          };

          // ── Render a mentor's map: rich, goal-ordered, with 2-hop nesting ──
          const REL_PHRASE: Record<string, { out: string; in: string }> = {
            produces: { out: "produces", in: "is produced by" },
            requires_skill: { out: "requires the skill", in: "is a skill required by" },
            requires_activity: { out: "requires the activity", in: "is an activity required by" },
            requires_deliverable: {
              out: "requires the deliverable",
              in: "is a deliverable required by",
            },
            uses_tool: { out: "uses the tool", in: "is a tool used by" },
            uses_practice: {
              out: "applies the Team Practice",
              in: "is a Team Practice applied by",
            },
            applies_method: { out: "applies the methodology", in: "is a methodology applied by" },
            performed_by: { out: "is performed by", in: "performs" },
            teaches_skill: { out: "teaches the skill", in: "is a skill taught by" },
            part_of: { out: "is part of", in: "contains" },
            targets_company_type: { out: "targets the company type", in: "is targeted by" },
            engages_stakeholder: {
              out: "engages the stakeholder",
              in: "is a stakeholder engaged by",
            },
            precedes: { out: "comes before", in: "comes after" },
            related_to: { out: "relates to", in: "relates to" },
            // RACI hats — teach cross-functional dynamics with the actual accountability
            responsible: { out: "is Responsible for", in: "is Responsible (RACI) —" },
            accountable: { out: "is Accountable for", in: "is Accountable (RACI) —" },
            consulted: { out: "is Consulted on", in: "is Consulted (RACI) —" },
            informed: { out: "is kept Informed on", in: "is Informed (RACI) —" },
            // Precise ("true") relations — the SPF field's real meaning, not a generic verb
            foundational_skill: {
              out: "builds on the foundational skill",
              in: "is a foundational skill for",
            },
            first_step_skill: { out: "starts by learning", in: "is a first step toward" },
            transferable_skill: {
              out: "transfers in the skill",
              in: "is a transferable skill for",
            },
            develops_skill: { out: "develops the skill", in: "is developed in" },
            prerequisite_skill: { out: "needs first the skill", in: "is a prerequisite for" },
            teaches_practice: { out: "teaches the practice", in: "is taught by" },
            requires_practice: { out: "requires the practice", in: "is required by" },
            applies_practice: { out: "applies the practice", in: "is applied by" },
            has_component: { out: "is built from the component", in: "is a component of" },
            learns_tool: { out: "learns the tool", in: "is a tool learned in" },
            learns_method: { out: "learns the methodology", in: "is a methodology learned in" },
            learns_deliverable: { out: "learns to produce", in: "is learned in" },
            target_duty: { out: "targets the role", in: "is the target role of" },
            delivered_in: { out: "is delivered in", in: "delivers" },
            performed_in: { out: "includes the activity", in: "is performed in" },
            follows: { out: "comes after", in: "comes before" },
          };
          const phrase = (rel?: string, dir?: string): string => {
            const p = REL_PHRASE[rel ?? ""];
            if (!p) return (rel ?? "relates to").replace(/_/g, " ");
            return dir === "in" ? p.in : p.out;
          };
          const NOISE_KEYS = new Set(["id", "slug", "name", "Data Type", "description"]);
          const narrative = (data: Record<string, unknown> | undefined, max: number): string => {
            if (!data) return "";
            const parts: string[] = [];
            for (const [k, v] of Object.entries(data)) {
              if (NOISE_KEYS.has(k)) continue;
              if (typeof v !== "string" || !v.trim()) continue;
              parts.push(`${k}: ${v.trim().slice(0, 220)}`);
              if (parts.length >= max) break;
            }
            return parts.join(" · ");
          };
          const nodeLabel = (t?: string) => (t ?? "").replace(/_/g, " ");

          const sections: string[] = [
            "\n\nFRAMEWORK GRAPH — authoritative Skills & Practices Framework relationships selected for THIS question.",
            "Teach the connections that move the learner toward what they asked: pick the few most relevant, explain how each relates to their goal, and ground every relationship and name strictly in this data (never invent one). The relationship verb and direction are authoritative. Weave it into your own mentor voice; do not dump the list.\n",
          ];
          let bytes = sections.reduce((s, x) => s + x.length, 0);
          const hop2Index = new Map<string, FwAnchorCtx>();
          for (const k of Object.keys(ctx2)) hop2Index.set(k, ctx2[k]);

          for (const a of anchors) {
            const entry = ctx1[`${a.entity_type}:${a.id}`];
            if (!entry?.anchor) continue;
            const an = entry.anchor;
            const anchorNarr = narrative(an.data, 3);
            const anchorUrls: string[] = []; // entity-page URLs for this anchor + its shown neighbors
            const au = spfPageUrl(an.type, an.slug);
            if (au) anchorUrls.push(au);
            const block: string[] = [
              `\n▸ ${an.name} [${nodeLabel(an.type)}]`,
              an.description ? `   ${an.description.slice(0, 300)}` : "",
              anchorNarr ? `   Key facts — ${anchorNarr}` : "",
              "   Related (most relevant to the goal first):",
            ];
            for (const n of entry.neighbors ?? []) {
              const arrow = n.dir === "in" ? "←" : "→";
              const nd = n.description ? ` — ${n.description.slice(0, 200)}` : "";
              const nNarr = narrative(n.data, 1);
              block.push(
                `     ${arrow} ${phrase(n.rel, n.dir)}: ${n.name} [${nodeLabel(n.type)}]${nd}` +
                  (nNarr ? `\n         (${nNarr})` : "")
              );
              const nu = spfPageUrl(n.type, n.slug);
              if (nu) anchorUrls.push(nu);
              // 2-hop: nest the strongest second-level links WITH their own descriptions, so Fleety
              // can EXPLAIN the second level (build knowledge), not just name it.
              const sub = hop2Index.get(`${n.type}:${n.id}`);
              if (sub?.neighbors?.length) {
                block.push(`         ↳ how ${n.name} connects (relevant to the goal):`);
                for (const s of sub.neighbors.slice(0, 3)) {
                  const sd = s.description ? ` — ${s.description.slice(0, 160)}` : "";
                  block.push(
                    `             · ${phrase(s.rel, s.dir)} ${s.name} [${nodeLabel(s.type)}]${sd}`
                  );
                }
              }
            }
            // Authored meaning of each (anchor type ↔ neighbor type) relationship present — the
            // framework's OWN definition, so Fleety teaches WHY they connect, not just that they do.
            const seenPairTypes = new Set<string>();
            const meaningLines: string[] = [];
            for (const n of entry.neighbors ?? []) {
              if (!n.type || seenPairTypes.has(n.type)) continue;
              seenPairTypes.add(n.type);
              const m = relMeaning(an.type, n.type);
              if (m)
                meaningLines.push(
                  `     • ${nodeLabel(an.type)} ↔ ${nodeLabel(n.type)}: ${m.replace(/\s+/g, " ").slice(0, 420)}`
                );
            }
            if (meaningLines.length) {
              block.push("   What these relationships MEAN (framework definitions):");
              block.push(...meaningLines);
            }
            const text = block.filter(Boolean).join("\n") + "\n";
            if (bytes + text.length > MAX_FRAMEWORK_CONTEXT_BYTES) {
              sections.push("\n[…further framework matches trimmed to fit the context budget]");
              break;
            }
            sections.push(text);
            bytes += text.length;
            graphSourceUrls.push(...anchorUrls); // only entities actually shown to the model
          }
          if (sections.length > 2) frameworkContext = sections.join("\n");
        }
      } catch (e) {
        log.warn(
          "framework",
          `framework graph injection failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
          { requestId }
        );
      }

      // Terminology alias map + audience tone preset now live in prompt.ts and
      // are injected by buildSystemPrompt. (Audience already detected above for
      // the L3 cache key.)

      // ── Canned answers (curator-approved) — highest priority ──────────
      let cannedContext = "";
      let cannedAnswerId: string | null = null;
      try {
        const { data: canned } = await supabase.rpc("fleety_match_canned_answers", {
          p_query: lastUserMessage.slice(0, 500),
          p_audience: audience,
          p_limit: 1,
        });
        const top = (canned ?? [])[0] as
          { id: string; answer_md: string; similarity: number } | undefined;
        // Never short-circuit to a canned answer when the member shared material to review.
        if (!hasMaterial && chatMode === "chat" && top && top.similarity >= 0.45) {
          cannedAnswerId = top.id;
          cannedContext = `\n\nCURATED ANSWER (admin-approved — start from this exact content; you may lightly tailor wording but must preserve every fact and link):\n${top.answer_md}\n`;
          // Wave 1 COST-W1-014: high-confidence canned hit short-circuits the
          // LLM call — stream the curated answer directly via the cache SSE
          // builder, same shape as an L3 cache hit.
          if (top.similarity >= 0.75) {
            supabase
              .rpc("fleety_record_cost", {
                _model: "canned",
                _tier: "B",
                _tokens_in: 0,
                _tokens_out: 0,
                _est_usd: 0.00005,
                _cache_hit: false,
                _canned_hit: true,
              })
              .then(
                () => {},
                () => {}
              );
            const headers: Record<string, string> = {
              ...corsHeaders,
              "Access-Control-Expose-Headers":
                "X-Fleety-Turn-Id, X-Fleety-Cache, X-Fleety-Intent, X-Fleety-Canned",
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
              "X-Fleety-Canned": "hit",
              "X-Fleety-Intent": routerDecision?.intent ?? "definition",
            };
            return new Response(buildCacheSSEStream(top.answer_md), { headers });
          }
        }
      } catch (e) {
        log.warn(
          "canned",
          `canned answer lookup failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
          { requestId }
        );
      }

      // ── Few-shot examples from highly-rated past Q&A ──────────────────
      let fewShotContext = "";
      try {
        const { data: shots } = await supabase.rpc("fleety_few_shot_examples", {
          p_query: lastUserMessage.slice(0, 500),
          p_limit: 3,
        });
        const rows = (shots ?? []) as Array<{ user_query: string; assistant_response: string }>;
        const usable = rows.filter((r) => r.assistant_response && r.assistant_response.length > 40);
        if (usable.length > 0) {
          fewShotContext =
            "\n\nEXAMPLES OF GREAT ANSWERS (past responses that earned a thumbs-up — match this tone, depth, and structure):\n" +
            usable
              .map(
                (r, i) =>
                  `\n[Example ${i + 1}]\nUser: ${r.user_query}\nFleety: ${r.assistant_response.slice(0, 1500)}`
              )
              .join("\n");
        }
      } catch (e) {
        log.warn(
          "fewshot",
          `few-shot lookup failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
          { requestId }
        );
      }

      // ── Intent classification + practical-mode retrieval ─────────────
      const intent: Intent = routerDecision?.intent ?? classifyIntent(lastUserMessage);
      const practical = isOperationalIntent(intent);
      log.info("intent", `Detected intent=${intent} practical=${practical} [${requestId}]`, {
        requestId,
        intent,
      });

      let playbookContext = "";
      let exampleContext = "";
      let actionChips: Array<{ label: string; action_type: string; target_url?: string | null }> =
        [];
      let playbookHits = 0;
      let exampleHits = 0;
      let topPlaybookSlug: string | null = null;

      if (practical) {
        type PbRow = {
          slug: string;
          title: string;
          intent: string;
          direct_answer: string;
          steps: unknown;
          done_criteria: string[];
          common_pitfalls: string[];
          ask_for_help: string | null;
          example_artifact_url: string | null;
          action_chips: unknown;
          similarity: number;
        };
        let pbRows: PbRow[] = [];

        // Tier 1: semantic match (cosine ≥ 0.55 ≈ similarity ≥ 0.55 since 1 - dist)
        if (haveEmbeddings) {
          try {
            const { data } = await supabase.rpc("fleety_match_playbooks_semantic", {
              p_query_embedding: vecLiteral(queryEmbedding!) as unknown as number[],
              p_audience: audience,
              p_limit: 3,
            });
            pbRows = ((data ?? []) as PbRow[]).filter((r) => (r.similarity ?? 0) >= 0.55);
          } catch (e) {
            log.warn(
              "playbooks",
              `semantic playbook failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
              { requestId }
            );
          }
        }

        // Tier 2: legacy trigram
        if (pbRows.length === 0) {
          try {
            const { data } = await supabase.rpc("fleety_match_playbooks", {
              p_query: lastUserMessage.slice(0, 500),
              p_audience: audience,
              p_limit: 2,
            });
            pbRows = ((data ?? []) as PbRow[]).filter((r) => (r.similarity ?? 0) >= 0.18);
          } catch (e) {
            log.warn(
              "playbooks",
              `trigram playbook failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
              { requestId }
            );
          }
        }

        // Tier 3: intent-based fallback so practical answers always have a spine
        if (pbRows.length === 0) {
          try {
            const { data } = await supabase.rpc("fleety_playbooks_by_intent", {
              p_intent: intent,
              p_audience: audience,
              p_limit: 2,
            });
            pbRows = (data ?? []) as PbRow[];
          } catch (e) {
            log.warn(
              "playbooks",
              `intent fallback failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
              { requestId }
            );
          }
        }

        playbookHits = pbRows.length;
        if (pbRows.length > 0) {
          topPlaybookSlug = pbRows[0].slug;
          playbookContext =
            "\n\nPLAYBOOKS (admin-authored — use as the spine of your practical answer):\n" +
            pbRows
              .map((p) => {
                const steps = Array.isArray(p.steps)
                  ? (p.steps as Array<{ title?: string; detail?: string; estimate?: string }>)
                  : [];
                const stepsText = steps.length
                  ? steps
                      .map(
                        (s, i) =>
                          `    ${i + 1}. ${s.title ?? ""}${s.estimate ? ` (${s.estimate})` : ""}${s.detail ? ` — ${s.detail}` : ""}`
                      )
                      .join("\n")
                  : "    (no steps provided)";
                return `\n▸ ${p.title} [${p.slug}]\n  direct_answer: ${p.direct_answer}\n  steps:\n${stepsText}\n  done_criteria: ${(p.done_criteria ?? []).join(" | ") || "(none)"}\n  pitfalls: ${(p.common_pitfalls ?? []).join(" | ") || "(none)"}\n  ask_for_help: ${p.ask_for_help ?? "(none)"}`;
              })
              .join("\n");

          const rawChips = Array.isArray(pbRows[0].action_chips)
            ? (pbRows[0].action_chips as Array<{
                label: string;
                action_type: string;
                target_url?: string | null;
              }>)
            : [];
          actionChips = rawChips.slice(0, 4).filter((c) => c && c.label && c.action_type);
          if (pbRows[0].example_artifact_url && actionChips.length < 4) {
            actionChips.push({
              label: "Open example artifact",
              action_type: "link_open",
              target_url: pbRows[0].example_artifact_url,
            });
          }
        }

        // Examples — semantic preferred, trigram fallback
        type ExRow = {
          slug: string;
          title: string;
          deliverable_type: string;
          summary: string;
          excerpt: string;
          source_url: string | null;
          similarity: number;
        };
        let exRows: ExRow[] = [];
        if (haveEmbeddings) {
          try {
            const { data } = await supabase.rpc("fleety_match_examples_semantic", {
              p_query_embedding: vecLiteral(queryEmbedding!) as unknown as number[],
              p_limit: 2,
            });
            exRows = ((data ?? []) as ExRow[]).filter((r) => (r.similarity ?? 0) >= 0.5);
          } catch (e) {
            log.warn(
              "examples",
              `semantic examples failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
              { requestId }
            );
          }
        }
        if (exRows.length === 0) {
          try {
            const { data } = await supabase.rpc("fleety_match_examples", {
              p_query: lastUserMessage.slice(0, 500),
              p_playbook_slug: topPlaybookSlug,
              p_limit: 2,
            });
            exRows = ((data ?? []) as ExRow[]).filter((r) => (r.similarity ?? 0) >= 0.15);
          } catch (e) {
            log.warn(
              "examples",
              `trigram examples failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
              { requestId }
            );
          }
        }
        exampleHits = exRows.length;
        if (exRows.length > 0) {
          exampleContext =
            "\n\nWORKED EXAMPLES (anonymized excerpts from real Tech Fleet deliverables — quote one briefly so the user sees what 'good' looks like):\n" +
            exRows
              .map(
                (e) =>
                  `\n• ${e.title} (${e.deliverable_type}) — ${e.summary}\n  excerpt: ${e.excerpt.slice(0, 800)}`
              )
              .join("\n");
        }
      }

      // ── USER CONTEXT block (active project, current quest, profile) ──
      let userContext = "";
      try {
        const [profileRes, rosterRes, questRes] = await Promise.all([
          supabase
            .from("profiles")
            .select("first_name, role, time_zone")
            .eq("user_id", user.id)
            .maybeSingle(),
          supabase
            .from("project_roster")
            .select("project_name, client_name, member_role, phase, status, end_date")
            .eq("member_email", user.email ?? "__none__")
            .in("status", ["Active", "Active Participant", "In Progress"])
            .order("synced_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
          supabase
            .from("user_quest_selections")
            .select("path_id, started_at, completed_at, quest_paths(title)")
            .eq("user_id", user.id)
            .is("completed_at", null)
            .order("updated_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
        ]);
        const lines: string[] = [];
        const p = profileRes.data as {
          first_name?: string;
          role?: string;
          time_zone?: string;
        } | null;
        if (p?.first_name) lines.push(`First name: ${p.first_name}`);
        if (p?.role) lines.push(`Self-described role: ${p.role}`);
        const r = rosterRes.data as {
          project_name?: string;
          client_name?: string;
          member_role?: string;
          phase?: string;
          end_date?: string;
        } | null;
        if (r?.project_name) {
          lines.push(
            `Active project: ${r.project_name}${r.client_name ? ` (client: ${r.client_name})` : ""}`
          );
          if (r.member_role) lines.push(`Their role on the project: ${r.member_role}`);
          if (r.phase) lines.push(`Current phase: ${r.phase}`);
          if (r.end_date) lines.push(`Project end date: ${r.end_date}`);
        }
        const q = questRes.data as {
          quest_paths?: { title?: string } | null;
          started_at?: string;
        } | null;
        if (q?.quest_paths?.title) lines.push(`Active quest: ${q.quest_paths.title}`);
        if (safeClientPath) {
          const pageLabelMap: Array<[RegExp, string]> = [
            [/^\/journey\/quests/, "Quests overview"],
            [/^\/journey\/active/, "Active project"],
            [/^\/journey/, "My Journey"],
            [/^\/projects\/openings/, "Project openings"],
            [/^\/projects\/[^/]+/, "Project detail"],
            [/^\/learning\/lesson/, "Lesson player"],
            [/^\/learning/, "Learning paths"],
            [/^\/resources/, "Resources"],
            [/^\/network/, "Network activity"],
            [/^\/profile/, "Profile"],
            [/^\/dashboard/, "Dashboard"],
            [/^\/admin/, "Admin area"],
          ];
          const friendly = pageLabelMap.find(([re]) => re.test(safeClientPath))?.[1];
          lines.push(`Currently viewing: ${friendly ?? safeClientPath} (${safeClientPath})`);
        }
        if (lines.length > 0) {
          userContext =
            "\n\nUSER CONTEXT (tailor your steps to this person's actual situation when relevant — do not echo this block back):\n" +
            lines.map((l) => `  - ${l}`).join("\n") +
            "\n";
        }
      } catch (e) {
        log.warn(
          "user-ctx",
          `user-context lookup failed [${requestId}]: ${e instanceof Error ? e.message : "unknown"}`,
          { requestId }
        );
      }

      // LLM07: Inject canary phrase into system prompt to detect leakage.
      // Order matters for "lost in the middle": put high-signal action context
      // (canned, user, playbooks, contract) at the TOP and bottom; bury the
      // big reference KB in the middle where models attend less.
      // D-17: the prompt is assembled by the pure builder in prompt.ts (single
      // source of truth, CI token-budget gated). This reproduces the exact
      // concatenation the handler used inline before — a no-behaviour-change
      // extraction.
      // UC-04 honesty hard-gate: if NOTHING grounded this turn (no KB, framework,
      // canned, playbook, example or few-shot context), swap the empty KB slot for
      // an explicit do-not-fabricate directive so the model answers honestly
      // instead of inventing playbooks/processes.
      const hasGrounding = !!(
        knowledgeContext ||
        frameworkContext ||
        cannedContext ||
        playbookContext ||
        exampleContext ||
        fewShotContext ||
        materialContext // member shared their own work to review — that IS the grounding
      );
      const groundedKnowledge = hasGrounding ? knowledgeContext : NO_KNOWLEDGE_DIRECTIVE;

      // G1 — structural scope gate (defense-in-depth for the prompt's STRICT SCOPE rule).
      // Refuse to GENERATE for a clearly off-topic message: stream a brief, warm redirect
      // with ZERO answer-LLM call. Requires BOTH signals — the router flagged it off-topic
      // AND retrieval found no Tech Fleet grounding — so a legitimate question that pulled
      // in SPF/guide content is never blocked (err toward answering when unsure). The router
      // fails safe: if it errored (null), outOfScope is falsy and we answer normally.
      if (routerDecision?.outOfScope && !hasGrounding && !cannedAnswerId) {
        log.info("scope", `out-of-scope refusal, no LLM call [${requestId}]`, {
          requestId,
          intent,
        });
        const redirect =
          "That's outside what I can help with — I'm here for Tech Fleet and your professional growth: workshops, milestones, Team Practices, deliverables, and career transitions. What can I help you with there?";
        return new Response(buildCacheSSEStream(redirect), {
          headers: {
            ...corsHeaders,
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "X-Fleety-Scope": "out-of-scope",
          },
        });
      }

      const fullSystemPrompt = buildSystemPrompt({
        audience,
        canaryPhrase: CANARY_PHRASE,
        practical,
        mode: chatMode,
        cannedContext,
        userContext,
        playbookContext,
        exampleContext,
        knowledgeContext: groundedKnowledge,
        frameworkContext,
        fewShotContext,
        webContext: webResult.context,
        materialContext,
      });
      log.info("ai", `Sending request to OpenRouter (DeepSeek) [${requestId}]`, {
        requestId,
        model: FLEETY_LLM_MODEL,
        systemPromptLength: fullSystemPrompt.length,
        webSourceCount: webResult.sources.length,
        frameworkContextLength: frameworkContext.length,
        audience,
        cannedHit: !!cannedAnswerId,
        fewShotChars: fewShotContext.length,
        intent,
        practical,
        mode: chatMode,
        playbookHits,
        exampleHits,
      });

      // D-17a / D-15: prompt version is the CI-injected git SHA (PROMPT_VERSION),
      // recorded per turn for observability. No DB-backed version weighting / A/B
      // layer (the fleety_prompt_versions table and Prompt Versions tab are gone).
      const promptVersion = Deno.env.get("PROMPT_VERSION") || "dev";

      // Capture per-turn signals (best-effort, non-blocking)
      const turnStart = Date.now();
      let signalTurnId: string | null = null;
      try {
        const { data: sig } = await supabase
          .from("fleety_turn_signals")
          .insert({
            conversation_id: conversation_id ?? null,
            user_id: user.id,
            user_query: lastUserMessage.slice(0, 2000),
            audience,
            kb_hit_count: kbHits.length,
            framework_hit_count: frameworkContext ? 1 : 0,
            web_hit_count: webResult.sources.length,
            canned_answer_id: cannedAnswerId,
            intent,
            playbook_hits: playbookHits,
            example_hits: exampleHits,
            prompt_version: promptVersion,
          })
          .select("id")
          .single();
        signalTurnId = sig?.id ?? null;
      } catch (_) {
        /* don't block chat on signal write */
      }

      // ── Cost counter (Cost Plan v2 §7) ────────────────────────────────
      // Estimate tokens using a 4-chars/token heuristic; record input now so
      // we still capture cost even if the streaming response is aborted.
      // Output tokens are accounted as max_tokens budget — refined in Phase 3.
      const estTokensIn =
        Math.ceil(fullSystemPrompt.length / 4) +
        Math.ceil(
          sanitizedMessages.reduce(
            (n: number, m: { content: string }) => n + (m.content?.length || 0),
            0
          ) / 4
        );
      const estUsd = estTokensIn * PRICE_IN_PER_TOKEN + 4096 * PRICE_OUT_PER_TOKEN * 0.4; // assume 40% of cap
      supabase
        .rpc("fleety_record_cost", {
          _model: FLEETY_LLM_MODEL,
          _tier: "B",
          _tokens_in: estTokensIn,
          _tokens_out: Math.round(4096 * 0.4),
          _est_usd: estUsd,
          _cache_hit: false,
          _canned_hit: !!cannedAnswerId,
        })
        .then(
          () => {},
          (e: unknown) =>
            log.warn("cost", `record_cost failed [${requestId}]`, {
              requestId,
              err: e instanceof Error ? e.message : String(e),
            })
        );

      // ── Cost guard HARD step: pause non-admin uncached turns ──────────
      if (costGuardStep === "hard" && audience !== "admin") {
        log.warn("cost-guard", `HARD step blocking non-admin uncached turn [${requestId}]`, {
          requestId,
        });
        return new Response(
          JSON.stringify({
            error:
              "Fleety is catching her breath. Try the search bar, the knowledge base, or office hours — she'll be back shortly.",
            guard: "hard",
          }),
          {
            status: 429,
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
              "Retry-After": "1800",
              "X-Fleety-Guard": "hard",
            },
          }
        );
      }

      // Cost guard caps output: medium 4096→2048, hard (admin only here) 4096→3072
      const maxTokensCap =
        costGuardStep === "medium" ? 2048 : costGuardStep === "hard" ? 3072 : 4096;

      // ── Generation with layered resilience (ADR-0044) ──────────────────────────────────────────
      // Never let a transient provider failure become a dead error. Two layers guard the live call:
      //   1) each model call goes through the shared bounded-retry policy (withRetries + Retry-After);
      //   2) if the PRIMARY answerer still fails, we try a FALLBACK model before giving up.
      // Budgets split by latency profile: streaming turns bound time-to-first-token; buffered
      // material/review turns (stream:false) bound full-answer generation (headers == whole answer).
      // Per-attempt timeout (time to a usable response) and the OVERALL shared budget for the whole
      // primary→fallback sequence.
      const perAttemptMs = materialWasReadable
        ? CHAT_GATEWAY_BUFFERED_ATTEMPT_MS
        : CHAT_GATEWAY_STREAM_ATTEMPT_MS;
      const overallDeadlineMs = materialWasReadable
        ? CHAT_GATEWAY_BUFFERED_OVERALL_MS
        : CHAT_GATEWAY_STREAM_OVERALL_MS;
      const callGateway = (model: string, deadlineMs: number): Promise<Response> =>
        withRetries(
          `fleety-chat-gateway:${model}`,
          async (signal) => {
            const res = await fetch(OPENROUTER_URL, {
              method: "POST",
              signal,
              headers: {
                Authorization: `Bearer ${LLM_API_KEY}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                model,
                temperature: FLEETY_LLM_TEMPERATURE, // determinism: no drift for the same question
                seed: FLEETY_LLM_SEED,
                // DeepSeek → US providers (data residency), via the one residency-pin owner.
                ...(model.includes("deepseek") ? { provider: OPENROUTER_PROVIDER } : {}),
                messages: [{ role: "system", content: fullSystemPrompt }, ...sanitizedMessages],
                // Material/review turns are generated NON-streamed so the whole answer can be validated
                // before release (strict capability-denial block, ADR-0034); all other turns stream live.
                stream: !materialWasReadable,
                // Braintrust: OpenRouter omits usage on a streamed call unless asked; request a
                // final usage frame on streamed turns. It is captured and dropped in the transform
                // below so the frontend SSE contract is unchanged. (ADR-0073)
                ...(!materialWasReadable ? { stream_options: { include_usage: true } } : {}),
                max_tokens: maxTokensCap, // LLM10 + Cost Plan v2 §7
              }),
            });
            await throwForLlmStatus(res); // 429 → wait+retry, 5xx → backoff+retry, 4xx → fail fast
            return res;
          },
          { timeoutMs: perAttemptMs, deadlineMs }
        );

      // Primary answerer, then the fallback model (skipped if unset or identical to the primary). Each
      // model draws from ONE shared wall-clock budget; when it is spent we stop and degrade (below)
      // rather than let a second full deadline stack up and trip the edge function wall-clock limit.
      const gatewayModels = [FLEETY_LLM_MODEL, FLEETY_LLM_FALLBACK_MODEL].filter(
        (m, i, a) => !!m && a.indexOf(m) === i
      );
      const gatewayStart = Date.now();
      let response: Response | null = null;
      let usedFallbackModel = false;
      let lastGatewayFailure: unknown = null;
      for (const model of gatewayModels) {
        const remainingMs = overallDeadlineMs - (Date.now() - gatewayStart);
        if (remainingMs <= 0) break; // shared budget spent → degrade, don't blow the wall-clock
        try {
          response = await callGateway(model, remainingMs);
          usedFallbackModel = model !== FLEETY_LLM_MODEL;
          if (usedFallbackModel)
            log.warn("ai", `primary model failed — answered via fallback model [${requestId}]`, {
              requestId,
              model,
            });
          break;
        } catch (e) {
          lastGatewayFailure = e;
          const cause = e instanceof Error && e.cause !== undefined ? e.cause : e;
          log.warn("ai", `gateway attempt failed [${requestId}]`, {
            requestId,
            model,
            err: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }

      // Shared response headers (sources/chips/intent) — identical for the streamed and the
      // buffered (strict material) paths; sources are code-guaranteed (D-08), independent of the model.
      const buildSSEHeaders = (opts?: { degraded?: boolean }): Record<string, string> => {
        const chipsB64 =
          actionChips.length > 0
            ? btoa(unescape(encodeURIComponent(JSON.stringify(actionChips))))
            : "";
        const srcUrls = [...new Set([...graphSourceUrls, ...extractSourceUrls(kbHits, 8)])]
          .filter((u) => /^https?:\/\//i.test(u))
          .slice(0, 8);
        const h: Record<string, string> = {
          ...corsHeaders,
          "Access-Control-Expose-Headers":
            "X-Fleety-Turn-Id, X-Fleety-Intent, X-Fleety-Chips, X-Fleety-Practical, X-Fleety-Mode, X-Fleety-Retrieval, X-Fleety-Cache, X-Fleety-Guard, X-Fleety-Sources, X-Fleety-Degraded",
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Fleety-Intent": intent,
          "X-Fleety-Practical": practical ? "1" : "0",
          "X-Fleety-Mode": chatMode,
          "X-Fleety-Retrieval": kbRetrievalMode,
          "X-Fleety-Cache": opts?.degraded ? "degraded" : "miss",
          "X-Fleety-Guard": costGuardStep,
        };
        if (opts?.degraded) h["X-Fleety-Degraded"] = "1";
        if (signalTurnId) h["X-Fleety-Turn-Id"] = signalTurnId;
        if (chipsB64) h["X-Fleety-Chips"] = chipsB64;
        if (srcUrls.length) h["X-Fleety-Sources"] = JSON.stringify(srcUrls);
        return h;
      };

      // Every model failed after retries. NEVER a dead error (ADR-0044): degrade to a useful,
      // ACCURATE answer built only from the sources already retrieved for this question, and report
      // LOUDLY so an outage stays visible to admins even though the trainee is not blocked (edge
      // rule: a failure the caller can't see must reach the observability sink).
      if (!response) {
        const cause =
          lastGatewayFailure instanceof Error && lastGatewayFailure.cause !== undefined
            ? lastGatewayFailure.cause
            : lastGatewayFailure;
        // Precise reason for admin alerting: out-of-credits (top up) vs a sustained throttle vs other.
        const reason =
          cause instanceof LlmTerminalError && /HTTP 402\b/.test(cause.message)
            ? "out_of_credits"
            : cause instanceof LlmRateLimitError
              ? "rate_limited"
              : "gateway_error";
        log.error("ai", `all gateway models failed — serving graceful degrade [${requestId}]`, {
          requestId,
          models: gatewayModels.join(","),
          reason,
          err: cause instanceof Error ? cause.message : String(cause),
        });
        // Durable record so a masked outage is queryable by admins, not only in ephemeral edge logs
        // (edge rule: a failure the caller can't see must reach the audit sink). Compose the shared
        // owner (correct RPC params + per-event cap/dedup so a sustained outage can't flood audit_log);
        // it is best-effort internally, so an audit failure can never break the degraded answer.
        void auditEdgeEvent(supabase, {
          fn: "techfleet-chat",
          event: "fleety_chat_degraded",
          recordId: requestId,
          userId: user.id,
          severity: "error",
          fields: [`reason:${reason}`],
          errorMessage: cause instanceof Error ? cause.message : String(cause),
        });
        const degradeSources = [...new Set([...graphSourceUrls, ...extractSourceUrls(kbHits, 8)])]
          .filter((u) => /^https?:\/\//i.test(u))
          .slice(0, 5);
        // Braintrust: all gateway models failed — mark the turn degraded (no answer span);
        // the handler's finally flushes the trace.
        trace?.log({ metadata: { exit: "degrade", degraded: true, reason } });
        return new Response(buildCacheSSEStream(buildDegradeMarkdown(degradeSources)), {
          headers: buildSSEHeaders({ degraded: true }),
        });
      }

      // ── STRICT capability-denial block (material/review turns) ─────────────────────────
      // On a turn holding the member's material, we must NEVER stream a reply that denies being
      // able to read it (ADR-0034). Streaming can't retract bytes already sent, so these turns are
      // generated non-streamed: validate the WHOLE answer, then release it — a denial is swapped for
      // an honest fallback before any of it reaches the member.
      if (materialWasReadable) {
        const data = (await response.json().catch(() => null)) as {
          choices?: Array<{ message?: { content?: unknown } }>;
        } | null;
        const rawContent =
          typeof data?.choices?.[0]?.message?.content === "string"
            ? data.choices[0].message.content
            : "";
        const { visible: parsedVisible, followups } = splitFollowups(rawContent);
        let visible = sanitizeAIOutput(parsedVisible).replace(/\s+$/, "");
        let outFollowups = followups;
        if (!visible) {
          // NOT a capability denial — the gateway returned a 200 with no usable content (empty
          // completion, a content filter, or an {error} envelope with no choices). Report it as a
          // GATEWAY issue with its own label so a provider degradation on review turns is never
          // misattributed to an ADR-0034 capability-denial regression during incident response.
          log.error("ai", `gateway returned no usable content on a material turn [${requestId}]`, {
            requestId,
            turnId: signalTurnId,
          });
          visible = CAPABILITY_DENIAL_FALLBACK;
          outFollowups = [];
        } else if (detectsCapabilityDenial(visible)) {
          log.error(
            "guard",
            `capability-denial blocked before it reached the member (material turn) [${requestId}]`,
            { requestId, turnId: signalTurnId }
          );
          visible = CAPABILITY_DENIAL_FALLBACK;
          outFollowups = [];
        }
        // Braintrust: buffered answer turn — record the answer span with real usage; the
        // handler's finally flushes the trace. Input is the conversation (NOT the system
        // prompt, which embeds retrieved context/material — see ADR-0073).
        if (trace) {
          const span = trace.llmSpan("answer", sanitizedMessages, {
            model: usedFallbackModel ? FLEETY_LLM_FALLBACK_MODEL : FLEETY_LLM_MODEL,
            streamed: false,
            used_fallback: usedFallbackModel,
          });
          span.log({
            output: visible,
            metrics: parseUsage((data as { usage?: unknown } | null)?.usage),
          });
          span.end();
          trace.log({ output: visible, metadata: { exit: "buffered" } });
        }
        // Material answers are board-specific and are never cache-read (reads bypass material
        // turns), so there is no cache write here.
        return new Response(buildCacheSSEStream(visible, outFollowups), {
          headers: buildSSEHeaders(),
        });
      }

      log.info("ai", `AI gateway streaming response started [${requestId}]`, { requestId });

      // Braintrust: open the streamed answer span now; it is finalised in the stream's flush
      // (the one point that runs at stream completion with the isolate still alive). Input is
      // the conversation (NOT the KB/material-laden system prompt — ADR-0073).
      const answerSpan =
        trace?.llmSpan("answer", sanitizedMessages, {
          model: usedFallbackModel ? FLEETY_LLM_FALLBACK_MODEL : FLEETY_LLM_MODEL,
          streamed: true,
          used_fallback: usedFallbackModel,
        }) ?? null;
      let capturedUsage: unknown = null;
      let firstTokenAt: number | null = null;

      // OWASP AI: Create a transform stream to sanitize AI output content
      // Only sanitize the actual text content inside delta.content, not the raw SSE/JSON framing.
      // Also: capture the full assistant response so we can write it to L3 cache on completion.
      let assistantBuffer = "";
      // Only cache GROUNDED answers. The response cache is permanent (it grows
      // and never time-expires), so an ungrounded/fabricated reply would be
      // served for the life of the kb_version. `hasGrounding` is false when no
      // KB / framework / canned / playbook / example / few-shot context backed
      // the turn (e.g. while retrieval is degraded) — never persist those.
      // Never cache a fallback-model answer: the L2/L3 store is permanent per kb_version, so a
      // flatter fallback reply would be replayed even after the primary model recovers (ADR-0044).
      const isCacheable =
        hasGrounding &&
        haveEmbeddings &&
        !cannedAnswerId &&
        webResult.sources.length === 0 &&
        lastUserMessage.length <= 800 &&
        !usedFallbackModel;
      const queryHash = isCacheable
        ? await sha256Hex(`${audience}|${lastUserMessage.trim().toLowerCase()}`)
        : "";

      // Follow-up sentinel detection. Once we see "<<FLEETY_FOLLOWUPS>>"
      // anywhere in streamed text, we stop forwarding content to the client
      // and capture everything after it for JSON parsing on flush.
      let visibleStream = "";
      let sentinelHit = false;
      let postSentinelBuf = "";
      let pendingTail = "";
      const SAFE_TAIL = FOLLOWUP_SENTINEL.length - 1;
      function splitSafe(s: string): [string, string] {
        if (s.length <= SAFE_TAIL) return ["", s];
        return [s.slice(0, s.length - SAFE_TAIL), s.slice(s.length - SAFE_TAIL)];
      }

      const sanitizeStream = new TransformStream({
        transform(chunk, controller) {
          const text = new TextDecoder().decode(chunk);
          const lines = text.split("\n");
          const sanitizedLines: string[] = [];

          for (const line of lines) {
            if (!line.startsWith("data: ") || line.trim() === "data: [DONE]") {
              sanitizedLines.push(line);
              continue;
            }
            try {
              const jsonStr = line.slice(6);
              const parsed = JSON.parse(jsonStr);
              // Braintrust: capture OpenRouter's final usage frame and DROP it (don't forward)
              // so the client never sees an unfamiliar frame. Usage may arrive standalone (empty
              // choices) or attached to a content frame (which we still forward).
              if (parsed && parsed.usage) {
                capturedUsage = parsed.usage;
                const hasChoices = Array.isArray(parsed.choices) && parsed.choices.length > 0;
                if (!hasChoices) continue;
              }
              const content = parsed?.choices?.[0]?.delta?.content;
              if (typeof content === "string") {
                const sanitized = sanitizeAIOutput(content);
                if (firstTokenAt === null && content.length > 0) firstTokenAt = Date.now();
                if (isCacheable) assistantBuffer += sanitized;

                if (sentinelHit) {
                  postSentinelBuf += sanitized;
                  parsed.choices[0].delta.content = "";
                } else {
                  const combined = pendingTail + sanitized;
                  const idx = combined.indexOf(FOLLOWUP_SENTINEL);
                  if (idx !== -1) {
                    sentinelHit = true;
                    const before = combined.slice(0, idx);
                    postSentinelBuf += combined.slice(idx + FOLLOWUP_SENTINEL.length);
                    pendingTail = "";
                    const cleaned = before.replace(/\s*\n?\s*$/, "");
                    parsed.choices[0].delta.content = cleaned;
                    visibleStream += cleaned;
                  } else {
                    const [emit, hold] = splitSafe(combined);
                    pendingTail = hold;
                    parsed.choices[0].delta.content = emit;
                    visibleStream += emit;
                  }
                }
              }
              sanitizedLines.push("data: " + JSON.stringify(parsed));
            } catch {
              sanitizedLines.push(line);
            }
          }

          controller.enqueue(new TextEncoder().encode(sanitizedLines.join("\n")));
        },
        flush(controller) {
          // Flush any held tail that never formed a sentinel.
          if (!sentinelHit && pendingTail.length > 0) {
            const frame = { choices: [{ delta: { content: pendingTail }, index: 0 }] };
            controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(frame) + "\n\n"));
            visibleStream += pendingTail;
            pendingTail = "";
          }

          // Parse follow-ups and emit a custom SSE frame for the client.
          if (sentinelHit) {
            const followups = parseFollowupArray(postSentinelBuf);

            if (followups.length > 0) {
              const frame = { fleety: { followups } };
              controller.enqueue(
                new TextEncoder().encode("data: " + JSON.stringify(frame) + "\n\n")
              );
            }
          }

          // Cache the visible (sentinel-stripped) text so replays match the UI.
          const cacheText = visibleStream || assistantBuffer;
          if (isCacheable && cacheText.length >= 80 && cacheText.length <= 16_000) {
            supabase
              .rpc("fleety_cache_store", {
                _query_hash: queryHash,
                _query_text: lastUserMessage.slice(0, 1000),
                _audience: audience,
                _response_md: cacheText,
                _sources: [],
                _tier: "B",
                _query_embedding: queryEmbedding
                  ? (vecLiteral(queryEmbedding) as unknown as number[])
                  : null,
                _turn_id: signalTurnId,
              })
              .then(
                () => {},
                (e: unknown) =>
                  log.warn(
                    "cache",
                    `cache_store failed [${requestId}]: ${e instanceof Error ? e.message : String(e)}`,
                    { requestId }
                  )
              );
          }

          // Braintrust: finalise the answer span + trace with the full visible answer and real
          // usage, then hand the trace to the post-response flush. This is the one point that
          // runs at stream completion with the isolate still alive (no waitUntil guarantee
          // otherwise). Fail-open — telemetry must never affect the stream close.
          try {
            if (answerSpan) {
              answerSpan.log({
                output: cacheText,
                metrics: {
                  ...parseUsage(capturedUsage),
                  ...(firstTokenAt !== null
                    ? { time_to_first_token: (firstTokenAt - gatewayStart) / 1000 }
                    : {}),
                },
              });
              answerSpan.end();
            }
            trace?.log({ output: cacheText, metadata: { exit: "streamed" } });
            void trace?.finish();
          } catch {
            /* fail-open: observability must never break the stream */
          }
        },
      });

      const sanitizedBody = response.body!.pipeThrough(sanitizeStream);

      // The stream flush hook above owns finishing this turn's trace; skip it in finally.
      streamedHandoff = true;
      return new Response(sanitizedBody, { headers: buildSSEHeaders() });
    } catch (err) {
      trace?.setError(err);
      log.error("handler", `Unhandled exception [${requestId}]`, { requestId }, err);
      // OWASP A09: Generic error message, no internal details
      return new Response(JSON.stringify({ error: "An unexpected error occurred" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    } finally {
      // Finalise the turn's trace on every non-streamed exit; no-op when disabled or null.
      if (!streamedHandoff) void trace?.finish();
    }
  })
);
