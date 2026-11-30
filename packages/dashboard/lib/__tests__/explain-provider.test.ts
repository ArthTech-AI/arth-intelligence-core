import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resolveProvider, AUTO_MODEL, resolveAutoModel } from "../explain-session";

// Env vars the resolver reads; cleared before each test for isolation.
const KEYS = [
  "ARTH_EXPLAIN_PROVIDER",
  "ARTH_EXPLAIN_MODEL",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OLLAMA_HOST",
  "LMSTUDIO_HOST",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_REGION",
];

describe("resolveProvider — LM Studio + multi-provider", () => {
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = {};
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("LM Studio: LMSTUDIO_HOST → openai path, /v1 base, auto model, no key", () => {
    process.env["LMSTUDIO_HOST"] = "http://host.docker.internal:1234";
    const p = resolveProvider();
    expect(p).toEqual({
      provider: "openai",
      model: AUTO_MODEL,
      apiKey: "",
      baseUrl: "http://host.docker.internal:1234/v1",
    });
  });

  it("LM Studio: trailing slash on host is normalized", () => {
    process.env["LMSTUDIO_HOST"] = "http://host.docker.internal:1234/";
    expect(resolveProvider()?.baseUrl).toBe("http://host.docker.internal:1234/v1");
  });

  it("LM Studio: explicit ARTH_EXPLAIN_MODEL (e.g. qwen) wins over auto-discovery", () => {
    process.env["LMSTUDIO_HOST"] = "http://host.docker.internal:1234";
    process.env["ARTH_EXPLAIN_MODEL"] = "qwen3-8b";
    expect(resolveProvider()?.model).toBe("qwen3-8b");
  });

  it("Ollama still defaults to llama3.1 (unchanged)", () => {
    process.env["OLLAMA_HOST"] = "http://host.docker.internal:11434";
    const p = resolveProvider();
    expect(p?.provider).toBe("openai");
    expect(p?.model).toBe("llama3.1");
    expect(p?.baseUrl).toBe("http://host.docker.internal:11434/v1");
  });

  it("OpenAI cloud: key → gpt-4o-mini default", () => {
    process.env["OPENAI_API_KEY"] = "sk-test";
    const p = resolveProvider();
    expect(p?.model).toBe("gpt-4o-mini");
    expect(p?.baseUrl).toBe("https://api.openai.com/v1");
    expect(p?.apiKey).toBe("sk-test");
  });

  it("ARTH_EXPLAIN_PROVIDER=lmstudio alias forces the openai path", () => {
    process.env["LMSTUDIO_HOST"] = "http://host.docker.internal:1234";
    process.env["ANTHROPIC_API_KEY"] = "sk-ant"; // would otherwise win auto-detect
    process.env["ARTH_EXPLAIN_PROVIDER"] = "lmstudio";
    const p = resolveProvider();
    expect(p?.provider).toBe("openai");
    expect(p?.baseUrl).toBe("http://host.docker.internal:1234/v1");
  });

  it("auto-detect order: Anthropic wins when multiple are set", () => {
    process.env["ANTHROPIC_API_KEY"] = "sk-ant";
    process.env["LMSTUDIO_HOST"] = "http://host.docker.internal:1234";
    expect(resolveProvider()?.provider).toBe("anthropic");
  });

  it("nothing configured → null (explain hides cleanly)", () => {
    expect(resolveProvider()).toBeNull();
  });
});

describe("resolveAutoModel — LM Studio /v1/models discovery", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns the first loaded model id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ data: [{ id: "qwen3-8b" }, { id: "llama-3" }] }),
      })),
    );
    await expect(resolveAutoModel("http://host.docker.internal:1234/v1", "")).resolves.toBe("qwen3-8b");
  });

  it("throws an actionable error when the server is unreachable (non-200)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 502, json: async () => ({}) })));
    await expect(resolveAutoModel("http://host.docker.internal:1234/v1", "")).rejects.toThrow(/could not list models/);
  });

  it("throws when no model is loaded", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })));
    await expect(resolveAutoModel("http://host.docker.internal:1234/v1", "")).rejects.toThrow(/no model loaded/);
  });
});
