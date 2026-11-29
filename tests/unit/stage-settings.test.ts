import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { getAIProvider, ANALYSIS_TASKS } from "@/lib/ai";
import { AnthropicProvider } from "@/lib/ai/providers/anthropic";
import { MockProvider } from "@/lib/ai/providers/mock";
import { TranslateRequestSchema } from "@/lib/ai/schemas/translation.schema";
import { IntentSchema } from "@/lib/ai/schemas/translation.schema";
import { runTranslationPipeline } from "@/lib/ai/translation/pipeline";
import { configStatus, serverConfig } from "@/lib/config";

const intent = { summary: "s", practicalObjective: "p", topic: "t", involvesSafety: false, safetyNote: "" };
const okResponse = (model: string, speed: string | null = null) => ({
  stop_reason: "end_turn", model, content: [{ type: "text", text: JSON.stringify(intent) }],
  usage: { input_tokens: 1, output_tokens: 1, speed },
});
const req = { task: "intent" as const, system: "s", prompt: "p", schema: IntentSchema, schemaName: "intent", input: {} };

describe("per-step model settings", () => {
  it("defaults to today's setup: one model and effort for every step, standard speed", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    const c = serverConfig();
    expect(c.writing).toEqual({ model: "claude-opus-5-5", effort: "medium", speed: "standard" });
    expect(c.analysis).toEqual(c.writing);
    expect(getAIProvider().model).toBe("claude-opus-5-5");
  });

  it("reads analysis settings and overrides, and ignores invalid values", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("AI_ANALYSIS_MODEL", "claude-sonnet-5-5");
    vi.stubEnv("AI_ANALYSIS_EFFORT", "low");
    vi.stubEnv("AI_SPEED", "warp");
    const c = serverConfig();
    expect(c.analysis).toEqual({ model: "claude-sonnet-5-5", effort: "low", speed: "standard" });
    expect(c.writing.speed).toBe("standard");
    expect(serverConfig({ AI_SPEED: "fast", AI_ANALYSIS_MODEL: "claude-haiku-5-5" })).toMatchObject({
      writing: { speed: "fast" }, analysis: { model: "claude-haiku-5-5", speed: "fast" },
    });
    expect(configStatus().ai.model).toBe("claude-opus-5-5 (analysis: claude-sonnet-5-5, low effort)");
  });

  it("routes analysis and checking to the analysis model, writing to the writing model", async () => {
    const seen: { task: string; model: string; effort: string; speed?: string }[] = [];
    // Spy on the provider class so each step's request settings are captured.
    const spy = vi.spyOn(AnthropicProvider.prototype, "generateObject").mockImplementation(async function (this: AnthropicProvider, request) {
      const self = this as unknown as { model: string; effort: string; speed: string };
      seen.push({ task: request.task, model: self.model, effort: self.effort, speed: self.speed });
      return new MockProvider().generateObject(request);
    });
    const provider = getAIProvider(serverConfig({ ANTHROPIC_API_KEY: "sk-ant-test", AI_ANALYSIS_MODEL: "claude-sonnet-5-5", AI_ANALYSIS_EFFORT: "low" }));
    expect(provider.model).toBe("claude-opus-5-5 (analysis: claude-sonnet-5-5, low effort)");
    await runTranslationPipeline(provider, TranslateRequestSchema.parse({ text: "Put your shoes on now." }));
    for (const call of seen) {
      const analysis = ANALYSIS_TASKS.has(call.task as never);
      expect(call, call.task).toMatchObject(analysis ? { model: "claude-sonnet-5-5", effort: "low" } : { model: "claude-opus-5-5", effort: "medium" });
    }
    expect(new Set(seen.map((c) => c.task))).toEqual(new Set(["intent", "demands", "generate", "validate"]));
    spy.mockRestore();
  });
});

describe("Anthropic adapter settings", () => {
  it("sends fast mode without SDK retries, and falls back to standard speed on a fast-mode 429", async () => {
    const create = vi.fn()
      .mockRejectedValueOnce(new Anthropic.RateLimitError(429, undefined, "fast limit", new Headers()))
      .mockResolvedValueOnce(okResponse("claude-opus-5-5", "standard"));
    const client = { beta: { messages: { create } } } as unknown as Anthropic;
    const provider = new AnthropicProvider({ apiKey: "k", model: "claude-opus-5-5", effort: "low", speed: "fast", timeoutMs: 1000, client });
    await expect(provider.generateObject(req)).resolves.toEqual(intent);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0][0]).toMatchObject({ speed: "fast", output_config: { effort: "low" } });
    expect(create.mock.calls[0][1]).toEqual({ maxRetries: 0 });
    expect(create.mock.calls[1][0]).not.toHaveProperty("speed");
  });

  it("does not fall back on other fast-mode errors", async () => {
    const create = vi.fn().mockRejectedValue(new Anthropic.AuthenticationError(401, undefined, "bad key", new Headers()));
    const provider = new AnthropicProvider({ apiKey: "k", model: "claude-opus-5-5", effort: "low", speed: "fast", timeoutMs: 1000, client: { beta: { messages: { create } } } as unknown as Anthropic });
    await expect(provider.generateObject(req)).rejects.toMatchObject({ code: "auth" });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("only requests server-side refusal fallbacks on models that support them", async () => {
    const create = vi.fn(async (params: Record<string, unknown>) => okResponse(String(params.model)));
    const client = { beta: { messages: { create } } } as unknown as Anthropic;
    await new AnthropicProvider({ apiKey: "k", model: "claude-haiku-5-5", effort: "low", timeoutMs: 1000, client }).generateObject(req);
    await new AnthropicProvider({ apiKey: "k", model: "claude-sonnet-5-5", effort: "low", timeoutMs: 1000, client }).generateObject(req);
    expect(create.mock.calls[0][0]).not.toHaveProperty("fallbacks");
    expect(create.mock.calls[0][0]).not.toHaveProperty("betas");
    expect(create.mock.calls[1][0]).toMatchObject({ fallbacks: "default", betas: ["server-side-fallback-2026-07-01"] });
    expect(create.mock.calls[1][0]).not.toHaveProperty("speed");
  });
});
