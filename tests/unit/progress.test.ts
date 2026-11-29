import { describe, expect, it } from "vitest";
import { MockProvider } from "@/lib/ai/providers/mock";
import { TranslateRequestSchema } from "@/lib/ai/schemas/translation.schema";
import type { GenerateInput } from "@/lib/ai/translation/inputs";
import { runTranslationPipeline } from "@/lib/ai/translation/pipeline";
import { parseWithSchema } from "@/lib/ai/json";
import type { AIProvider, GenerateObjectRequest } from "@/lib/ai/types";
import { STYLE_IDS, type TranslationProgress } from "@/lib/types";

const request = (text = "Put your shoes on now.") => TranslateRequestSchema.parse({ text });

describe("translation progress events", () => {
  it("reports the analysis, then the draft alternatives, before the result is returned", async () => {
    const events: TranslationProgress[] = [];
    const result = await runTranslationPipeline(new MockProvider(), request(), { onProgress: (e) => events.push(e) });

    expect(events[0].stage).toBe("analysis");
    const analysis = events[0] as Extract<TranslationProgress, { stage: "analysis" }>;
    expect(analysis.demandAnalysis).toEqual(result.demandAnalysis);
    expect(analysis.intent).toEqual(result.intent);

    const draft = events[1] as Extract<TranslationProgress, { stage: "draft" }>;
    expect(draft.stage).toBe("draft");
    expect(draft.rewriting).toEqual([]);
    expect(draft.alternatives.map((a) => a.style).sort()).toEqual([...STYLE_IDS].sort());
    expect(draft.overallExplanation).toBe(result.overallExplanation);
  });

  it("reports which alternatives are being rewritten when one fails the checks", async () => {
    const mock = new MockProvider();
    const provider: AIProvider = {
      id: "anthropic", model: "test", isLive: true,
      async generateObject<T>(req: GenerateObjectRequest<T>): Promise<T> {
        const input = req.input as GenerateInput;
        if (req.task === "generate" && input.styles.length === 6) {
          const good = (await mock.generateObject(req)) as unknown as { alternatives: { style: string; text: string; explanation: string }[]; overallExplanation: string };
          good.alternatives = good.alternatives.map((a) => (a.style === "playful" ? { ...a, text: "You need to hurry up now." } : a));
          return parseWithSchema(req.schema, good);
        }
        return mock.generateObject(req);
      },
    };
    const events: TranslationProgress[] = [];
    await runTranslationPipeline(provider, request(), { onProgress: (e) => events.push(e) });
    const drafts = events.filter((e): e is Extract<TranslationProgress, { stage: "draft" }> => e.stage === "draft");
    expect(drafts).toHaveLength(2);
    expect(drafts[0].alternatives.find((a) => a.style === "playful")!.text).toBe("You need to hurry up now.");
    expect(drafts[1].rewriting).toEqual(["playful"]);
    expect(drafts[1].alternatives.find((a) => a.style === "playful")!.text).not.toBe("You need to hurry up now.");
  });

  it("never lets a failing progress listener break the translation", async () => {
    const result = await runTranslationPipeline(new MockProvider(), request(), {
      onProgress: () => {
        throw new Error("listener broke");
      },
    });
    expect(result.alternatives).toHaveLength(6);
  });
});
