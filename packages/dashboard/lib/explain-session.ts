import "server-only";

// ─── explain-session (Approach B) ─────────────────────────────────────────────
// Grounded LLM narrative: turns the SAME deterministic facts (Approach A) into a
// plain-language "what happened" for a human. The model is hard-constrained to the
// provided facts — it cannot invent tools, agents, costs, files, or outcomes that
// aren't listed — so it can't hallucinate. Opt-in (on-demand) to control cost.

import Anthropic from "@anthropic-ai/sdk";
import type { FindingsDoc } from "@arth/engine";
import type { SessionAgentDag } from "./queries-agent-dag";
import { interpretUnit } from "./interpret-unit";
import type { SkillCostAttribution } from "./queries-cost-rollup";

// ─── Provider resolution (multi-provider, env-driven) ────────────────────────
// Explain works with whichever provider key is configured — Anthropic, any
// OpenAI-compatible endpoint (OpenAI, Ollama, LM Studio, Groq, OpenRouter, gateways),
// Gemini, or Bedrock (API-key / bearer token, not full IAM). Auto-detects by env;
// ARTH_EXPLAIN_PROVIDER forces one (accepts "lmstudio"/"ollama" aliases for the
// OpenAI-compatible locals), ARTH_EXPLAIN_MODEL overrides the model. LM Studio with
// no explicit model auto-discovers the loaded model (e.g. qwen) via /v1/models.
type Provider = "anthropic" | "openai" | "gemini" | "bedrock";
interface ResolvedProvider {
  provider: Provider;
  model: string;
  apiKey: string;       // bearer/api key; "" for keyless local Ollama
  baseUrl?: string;     // OpenAI-compatible base; Bedrock region host
}

// Sentinel model for a local OpenAI-compatible server (LM Studio) where there is no
// canonical default model — resolved at call time by querying `${baseUrl}/models`
// and taking the loaded model. Lets a user run any model (e.g. qwen) without having
// to look up and type its exact id.
export const AUTO_MODEL = "__auto__";

export function resolveProvider(): ResolvedProvider | null {
  // Accept friendly aliases for the OpenAI-compatible locals; both run the `openai` path.
  const rawForced = process.env["ARTH_EXPLAIN_PROVIDER"]?.toLowerCase();
  const forced = (rawForced === "lmstudio" || rawForced === "ollama" ? "openai" : rawForced) as
    | Provider
    | undefined;
  const mo = process.env["ARTH_EXPLAIN_MODEL"];
  const A = process.env["ANTHROPIC_API_KEY"];
  const O = process.env["OPENAI_API_KEY"];
  const OB = process.env["OPENAI_BASE_URL"];
  const OL = process.env["OLLAMA_HOST"];
  const LM = process.env["LMSTUDIO_HOST"]; // LM Studio's OpenAI-compatible server (default :1234)
  const G = process.env["GEMINI_API_KEY"] ?? process.env["GOOGLE_API_KEY"];
  const B = process.env["AWS_BEARER_TOKEN_BEDROCK"];
  const region = process.env["AWS_REGION"] ?? "us-east-1";

  const withV1 = (host: string) => `${host.replace(/\/$/, "")}/v1`;

  const pick = (p: Provider): ResolvedProvider | null => {
    if (p === "anthropic" && A) return { provider: p, model: mo ?? "claude-haiku-4-5", apiKey: A };
    if (p === "openai" && (O || OB || OL || LM)) {
      // Base URL precedence: explicit OpenAI base → Ollama → LM Studio → OpenAI cloud.
      const baseUrl = OB ?? (OL ? withV1(OL) : LM ? withV1(LM) : "https://api.openai.com/v1");
      // Model: explicit override wins; Ollama defaults to llama3.1; LM Studio (no explicit
      // model, no OpenAI key/base) auto-discovers the loaded model; else OpenAI's gpt-4o-mini.
      const model =
        mo ??
        (OL && !O ? "llama3.1" : LM && !O && !OB ? AUTO_MODEL : "gpt-4o-mini");
      return { provider: p, model, apiKey: O ?? "", baseUrl };
    }
    if (p === "gemini" && G) return { provider: p, model: mo ?? "gemini-2.0-flash", apiKey: G };
    if (p === "bedrock" && B) {
      return { provider: p, model: mo ?? "anthropic.claude-3-5-haiku-20241022-v1:0", apiKey: B,
        baseUrl: `https://bedrock-runtime.${region}.amazonaws.com` };
    }
    return null;
  };

  if (forced) return pick(forced);
  return pick("anthropic") ?? pick("openai") ?? pick("gemini") ?? pick("bedrock");
}

/** Resolve the LM Studio AUTO_MODEL sentinel to a concrete model id via `${baseUrl}/models`. */
export async function resolveAutoModel(baseUrl: string, apiKey: string): Promise<string> {
  const res = await fetch(`${baseUrl}/models`, {
    headers: { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
  });
  if (!res.ok) {
    throw new Error(
      `explain: could not list models from ${baseUrl}/models (HTTP ${res.status}). ` +
        `Is the LM Studio server started and serving on the network? ` +
        `Or set ARTH_EXPLAIN_MODEL to a loaded model id.`,
    );
  }
  const j = (await res.json()) as { data?: Array<{ id?: string }> };
  const id = j.data?.find((m) => m.id)?.id;
  if (!id) {
    throw new Error(
      `explain: no model loaded in LM Studio at ${baseUrl}. Load a model (e.g. qwen) ` +
        `or set ARTH_EXPLAIN_MODEL.`,
    );
  }
  return id;
}

export interface ExplainInput {
  dag: SessionAgentDag;
  skillCost: SkillCostAttribution;
  projectId: string | null;
}

/** Build the grounded fact-set — the ONLY information the model is allowed to use. */
export function buildFacts(input: ExplainInput): string {
  const lines: string[] = [];
  if (input.projectId) lines.push(`Project: ${input.projectId}`);
  const ms = input.dag.totalDurationMs;
  const dur = ms < 60_000 ? `~${Math.max(1, Math.round(ms / 1000))}s` : `~${Math.round(ms / 60_000)}m`;
  lines.push(`Total: ${input.dag.totalCostUsd != null ? `$${input.dag.totalCostUsd.toFixed(2)}` : "unknown cost"}, ${dur}.`);
  if (input.skillCost.rows.length > 0) {
    const byskill = input.skillCost.rows
      .map((r) => `${r.skill} $${r.costUsd.toFixed(2)}`)
      .join(", ");
    lines.push(`Cost by skill: ${byskill}.`);
  }

  for (const n of input.dag.nodes.filter((x) => x.parentNodeId === null)) {
    const it = interpretUnit(n);
    lines.push("");
    lines.push(`[${n.kind} /${n.slug}] status=${n.status}`);
    if (it.ask) lines.push(`  Asked: ${it.ask}`);
    const agents = [...new Set(n.childAgents.map((c) => c.subagentType))];
    if (agents.length) lines.push(`  Sub-agents dispatched: ${agents.join(", ")}`);
    if (it.navigation.length) lines.push(`  Moves: ${it.navigation.map((m) => `${m.label} (${m.count}×)`).join(", ")}`);
    if (n.updates && n.updates.length) lines.push(`  Progress (Claude's own words): ${n.updates.slice(0, 8).map((u) => `"${u}"`).join("; ")}`);
    if (it.outcome) lines.push(`  Outcome: ${it.outcome}`);
    if (n.toolErrorCount > 0) lines.push(`  ${n.toolErrorCount} tool failure(s)${n.status === "done" ? " (recovered)" : ""}`);
  }
  return lines.join("\n");
}

const SYSTEM = `You explain an AI coding session to a developer or engineering manager in 3–5 sentences of flowing prose.

HARD RULES (a violation is a critical failure):
- Use ONLY the facts provided below. Do NOT invent or infer tools, agents, files, costs, durations, outcomes, or steps that are not explicitly listed.
- If something is not in the facts, do not mention it. Never guess or embellish.
- Explain: what was asked, how it navigated the work (which skills/agents/moves), and the result.
- Plain language. No markdown headings, no bullet lists, no fabricated specifics.`;

function isTextBlock(b: Anthropic.ContentBlock): b is Anthropic.TextBlock {
  return b.type === "text";
}

/**
 * Whether the grounded-explain feature is available — i.e. ANY supported LLM
 * provider key is configured. Explain calls the provider API directly (not the
 * user's Claude Code subscription), and the setup flow doesn't provision a key by
 * default, so keyless installs must degrade gracefully rather than error.
 */
export function explainAvailable(): boolean {
  return resolveProvider() !== null;
}

const MAX_TOKENS = 320;

// Dispatch the grounded prompt to the resolved provider. Anthropic via SDK; the
// rest via fetch (no extra deps) — OpenAI-compatible covers OpenAI/Ollama/Groq/
// OpenRouter/gateways; Gemini + Bedrock (bearer token) have their own shapes.
async function callProvider(p: ResolvedProvider, system: string, user: string, maxTokens = MAX_TOKENS): Promise<string> {
  if (p.provider === "anthropic") {
    const client = new Anthropic({ apiKey: p.apiKey });
    const resp = await client.messages.create({
      model: p.model, max_tokens: maxTokens, system,
      messages: [{ role: "user", content: user }],
    });
    return resp.content.filter(isTextBlock).map((b) => b.text).join("");
  }
  if (p.provider === "openai") {
    // LM Studio with no explicit model: discover the loaded model (e.g. qwen) on demand.
    const model = p.model === AUTO_MODEL ? await resolveAutoModel(p.baseUrl!, p.apiKey) : p.model;
    const res = await fetch(`${p.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {}) },
      body: JSON.stringify({ model, max_tokens: maxTokens,
        messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
    });
    if (!res.ok) throw new Error(`explain (openai-compatible) failed: ${res.status}`);
    const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return j.choices?.[0]?.message?.content ?? "";
  }
  if (p.provider === "gemini") {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${p.model}:generateContent?key=${encodeURIComponent(p.apiKey)}`;
    const res = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      }),
    });
    if (!res.ok) throw new Error(`explain (gemini) failed: ${res.status}`);
    const j = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    return j.candidates?.[0]?.content?.parts?.map((x) => x.text ?? "").join("") ?? "";
  }
  // bedrock — Converse API with an API key (bearer token), no SigV4.
  const res = await fetch(`${p.baseUrl}/model/${encodeURIComponent(p.model)}/converse`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${p.apiKey}` },
    body: JSON.stringify({
      system: [{ text: system }],
      messages: [{ role: "user", content: [{ text: user }] }],
      inferenceConfig: { maxTokens: maxTokens },
    }),
  });
  if (!res.ok) throw new Error(`explain (bedrock) failed: ${res.status}`);
  const j = (await res.json()) as { output?: { message?: { content?: Array<{ text?: string }> } } };
  return j.output?.message?.content?.map((x) => x.text ?? "").join("") ?? "";
}

export async function explainSession(input: ExplainInput): Promise<string> {
  const p = resolveProvider();
  if (!p) {
    throw new Error(
      "No LLM provider configured for explain (set one of ANTHROPIC_API_KEY / OPENAI_API_KEY / OPENAI_BASE_URL / OLLAMA_HOST / LMSTUDIO_HOST / GEMINI_API_KEY / AWS_BEARER_TOKEN_BEDROCK)",
    );
  }
  const facts = buildFacts(input);
  const user = `Facts about the session:\n\n${facts}\n\nExplain this session, grounded strictly in the facts above.`;
  const text = (await callProvider(p, SYSTEM, user)).trim();
  return text || "No explanation available.";
}

// ─── Knowledge digest (calibrate "what we found") ────────────────────────────
// Reuses the same provider to turn a calibrate's profile + KB into a punchy,
// human-first digest shown ABOVE the detailed sections, so a developer instantly
// learns the headline + key findings about their codebase. Strictly grounded.

export interface KnowledgeDigest {
  summary: string;
  highlights: string[];
}

const CALIBRATE_DIGEST_SYSTEM = `You are a senior engineer giving a developer a fast, high-signal read on their own codebase, derived from an automated calibration. Ground EVERYTHING strictly in the provided content — never invent facts. Output STRICT JSON only, no prose and no code fences:
{"summary":"2-3 punchy sentences — what this codebase is, and the single most important thing to know about it","highlights":["4-6 short, specific, standalone findings a developer would call 'good to know' — architecture, conventions, risks, domain, gotchas"]}`;

const PLANNING_DIGEST_SYSTEM = `You are a senior engineer recapping an automated PLANNING session for a developer. In it, planning agents took a feature request, researched the codebase, wrote user stories + a PRD, weighed approaches, and produced a feasibility verdict. Tell the STORY of the planning — what was asked and how the plan came together — grounded STRICTLY in the provided content; never invent. Output STRICT JSON only, no prose and no code fences:
{"summary":"2-3 sentences — what was asked to be planned, and the feasibility verdict + the single biggest risk or decision","highlights":["4-6 short standalone items covering: what was requested, the top user stories, the key design decisions the agents converged on, which agents/roles took part in the planning, and the most critical edge cases or open questions"]}`;

/** Flatten a parsed FindingsDoc (calibrate or planning) into grounding text. */
export function buildDigestContent(doc: FindingsDoc): string {
  const parts: string[] = [];
  if (doc.kind === "cloud-calibrate") {
    if (doc.projectName) parts.push(`Codebase calibration of: ${doc.projectName}`);
    if (doc.summary) parts.push(doc.summary);
    for (const s of doc.sections) parts.push(`## ${s.title}\n${s.markdown}`);
    for (const [key, md] of Object.entries(doc.knowledge)) if (md) parts.push(`## ${key}\n${md}`);
  } else {
    if (doc.feature) parts.push(`Feature plan: ${doc.feature}`);
    if (doc.feasibility) parts.push(`Feasibility: ${doc.feasibility}`);
    for (const s of doc.sections) parts.push(`## ${s.title}\n${s.markdown}`);
  }
  return parts.join("\n\n");
}

/** Generate the digest, or null when no LLM provider is configured / it fails. */
export async function knowledgeDigest(
  content: string,
  kind: "calibrate" | "planning" = "calibrate"
): Promise<KnowledgeDigest | null> {
  const p = resolveProvider();
  if (!p) return null;
  const system = kind === "planning" ? PLANNING_DIGEST_SYSTEM : CALIBRATE_DIGEST_SYSTEM;
  const label = kind === "planning" ? "Planning session output" : "Calibration of the codebase";
  const user = `${label}:\n\n${content.slice(0, 14000)}\n\nReturn the JSON digest now.`;
  let raw: string;
  try {
    raw = (await callProvider(p, system, user, 700)).trim();
  } catch {
    return null;
  }
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    const j = JSON.parse(cleaned) as { summary?: unknown; highlights?: unknown };
    const summary = typeof j.summary === "string" ? j.summary.trim() : "";
    const highlights = Array.isArray(j.highlights)
      ? j.highlights.map((h) => String(h).trim()).filter(Boolean).slice(0, 6)
      : [];
    if (!summary && highlights.length === 0) return null;
    return { summary, highlights };
  } catch {
    // Non-JSON response — use it as the summary so we still show something useful.
    return cleaned ? { summary: cleaned.slice(0, 500), highlights: [] } : null;
  }
}
