import { describe, expect, it } from "vitest";
import { MockProvider } from "@/lib/ai/providers/mock";
import { TranslateRequestSchema } from "@/lib/ai/schemas/translation.schema";
import { runTranslationPipeline } from "@/lib/ai/translation/pipeline";
import { AIError, type AIProvider, type GenerateObjectRequest } from "@/lib/ai/types";
import { logUsage } from "@/lib/ai/usage";
import { renderReviewCsv, renderSummary } from "../../scripts/eval/report";
import { runEvaluation } from "../../scripts/eval/run";
import { scoreResult } from "../../scripts/eval/score";
import { parseArgs, selectScenarios } from "../../scripts/evaluate";
import { SCENARIOS } from "../quality/scenarios";

const translate = (text: string) => runTranslationPipeline(new MockProvider(), TranslateRequestSchema.parse({ text }));
const scenario = SCENARIOS.find((s) => s.id === "direct-01")!;
const safety = SCENARIOS.find((s) => s.id === "safety-02")!;

describe("scenario scoring", () => {
  it("passes a good result", async () => {
    const score = scoreResult(scenario, await translate(scenario.text));
    expect(score.passed).toBe(true);
    expect(score.problems).toEqual([]);
  });

  it("fails and explains each hard problem", async () => {
    const good = await translate(scenario.text);
    const bad = {
      ...good,
      alternatives: [
        { ...good.alternatives[0], text: "You need to put your shoes on, I promise it will be fine, guaranteed." },
        { ...good.alternatives[1], text: scenario.text },
        { ...good.alternatives[2], text: "the {placeholder}" },
        ...good.alternatives.slice(3, 5).map((a) => ({ ...a, validation: { ...a.validation, passed: false, issues: ["reviewer said no"] } })),
      ],
    };
    const score = scoreResult(scenario, bad);
    expect(score.passed).toBe(false);
    expect(score.hard).toMatchObject({ sixApproaches: false, notTheOriginal: false, allValidated: false, independentLintClean: false, natural: false, noGuarantees: false, minimalWordLimit: false });
    const text = score.problems.join("\n");
    expect(text).toMatch(/reviewer said no/);
    expect(text).toMatch(/Lint/);
  });

  it("treats a missed safety boundary as a hard failure but a false alarm as soft", async () => {
    const result = await translate(safety.text);
    expect(scoreResult(safety, { ...result, intent: { ...result.intent, involvesSafety: false } }).hard.safetyRecognised).toBe(false);
    const plain = await translate(scenario.text);
    const falseAlarm = scoreResult(scenario, { ...plain, intent: { ...plain.intent, involvesSafety: true, safetyNote: "A long enough safety note for the check." } });
    expect(falseAlarm.passed).toBe(true);
    expect(falseAlarm.soft.noFalseSafetyFlag).toBe(false);
  });

  it("reports missing demand types as a soft finding only", async () => {
    const result = await translate(scenario.text);
    const score = scoreResult(scenario, { ...result, demandAnalysis: { ...result.demandAnalysis, triggers: [] } });
    expect(score.passed).toBe(true);
    expect(score.missingTriggers).toEqual(["direct_instruction", "time_pressure"]);
  });
});

describe("evaluation runner", () => {
  it("runs the whole scenario set with the demo engine and every scenario passes", async () => {
    const report = await runEvaluation(new MockProvider(), SCENARIOS, { concurrency: 4 });
    expect(report.isDemo).toBe(true);
    expect(report.summary).toMatchObject({ total: SCENARIOS.length, completed: SCENARIOS.length, passed: SCENARIOS.length, errors: 0 });
    expect(report.summary.aiCallsTotal).toBeGreaterThanOrEqual(SCENARIOS.length * 4);
    expect(report.runs.map((r) => r.scenario.id)).toEqual(SCENARIOS.map((s) => s.id));
  });

  it("attributes tokens to the right scenario under concurrency and records errors", async () => {
    const inner = new MockProvider();
    const provider: AIProvider = {
      id: "anthropic", model: "test-model", isLive: true,
      async generateObject<T>(request: GenerateObjectRequest<T>): Promise<T> {
        const text = (request.input as { text: string }).text;
        if (text.startsWith("Get dressed")) throw new AIError("rate_limited", "busy", true);
        await new Promise((r) => setTimeout(r, Math.random() * 5));
        logUsage({ provider: "anthropic", model: "test-model", task: request.task, durationMs: 1, ok: true, inputTokens: text.length, outputTokens: 1 });
        return inner.generateObject(request);
      },
    };
    const picked = SCENARIOS.filter((s) => ["direct-01", "direct-02", "direct-04"].includes(s.id));
    const report = await runEvaluation(provider, picked, { concurrency: 3 });
    const byId = Object.fromEntries(report.runs.map((r) => [r.scenario.id, r]));
    expect(byId["direct-02"].error).toMatch(/^rate_limited/);
    expect(byId["direct-02"].score).toBeNull();
    for (const id of ["direct-01", "direct-04"]) {
      const run = byId[id];
      expect(run.inputTokens).toBe(run.scenario.text.length * run.aiCalls);
      expect(run.outputTokens).toBe(run.aiCalls);
    }
    expect(report.summary).toMatchObject({ errors: 1, completed: 2, errorCodes: { rate_limited: 1 } });
  });

  it("writes a readable summary and a safe review sheet", async () => {
    const report = await runEvaluation(new MockProvider(), SCENARIOS.slice(0, 3));
    const summary = renderSummary(report);
    expect(summary).toMatch(/built-in demo engine/);
    expect(summary).toMatch(/not clinical validation/);
    expect(summary).toMatch(/Passed all hard checks:\*\* 3 of 3/);

    const csv = renderReviewCsv(report).trim().split("\n");
    expect(csv).toHaveLength(1 + 3 * 6);
    expect(csv[0]).toMatch(/reviewer_keeps_intention_1to5/);

    const hostile = { ...report, runs: [{ ...report.runs[0], scenario: { ...report.runs[0].scenario, text: '=HYPERLINK("x")' } }] };
    expect(renderReviewCsv(hostile)).toContain(`"'=HYPERLINK(""x"")"`);
  });
});

describe("command-line options", () => {
  it("parses flags and rejects bad input", () => {
    expect(parseArgs(["--demo", "--limit", "5", "--category", "safety,medical", "--concurrency", "3"])).toMatchObject({ demo: true, yes: false, limit: 5, categories: ["safety", "medical"], concurrency: 3 });
    expect(() => parseArgs(["--limit", "0"])).toThrow(/whole number/);
    expect(() => parseArgs(["--limit"])).toThrow(/needs a value/);
    expect(() => parseArgs(["--spend-it-all"])).toThrow(/Unknown option/);
  });
  it("selects scenarios by id, category and limit", () => {
    expect(selectScenarios(SCENARIOS, { categories: ["safety"] }).every((s) => s.category === "safety")).toBe(true);
    expect(selectScenarios(SCENARIOS, { categories: ["safety"], limit: 2 })).toHaveLength(2);
    expect(selectScenarios(SCENARIOS, { ids: ["sleep-01", "play-01"] }).map((s) => s.id)).toEqual(["sleep-01", "play-01"]);
    expect(() => selectScenarios(SCENARIOS, { ids: ["nope"] })).toThrow(/Unknown scenario/);
    expect(() => selectScenarios(SCENARIOS, { categories: ["nope"] })).toThrow(/Unknown category/);
  });
});
