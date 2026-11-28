import { AsyncLocalStorage } from "node:async_hooks";
import { TranslateRequestSchema } from "../../src/lib/ai/schemas/translation.schema";
import { runTranslationPipeline } from "../../src/lib/ai/translation/pipeline";
import { AIError, type AIProvider, type GenerateObjectRequest } from "../../src/lib/ai/types";
import { onUsage } from "../../src/lib/ai/usage";
import type { TranslationResult } from "../../src/lib/types";
import type { Scenario } from "../../tests/quality/scenarios";
import { HARD_CHECKS, SOFT_CHECKS, scoreResult, type HardCheck, type ScenarioScore, type SoftCheck } from "./score";

export interface ScenarioRun {
  scenario: Scenario;
  result: TranslationResult | null;
  score: ScenarioScore | null;
  error: string | null;
  durationMs: number;
  /** Logical AI calls made by the pipeline (stage calls, including regenerations). */
  aiCalls: number;
  /** Provider requests that returned token usage (includes transport retries). */
  inputTokens: number;
  outputTokens: number;
}

export interface EvaluationReport {
  startedAt: string;
  finishedAt: string;
  provider: string;
  model: string;
  isDemo: boolean;
  runs: ScenarioRun[];
  summary: EvaluationSummary;
}

export interface EvaluationSummary {
  total: number;
  completed: number;
  passed: number;
  errors: number;
  hardRates: Record<HardCheck, number>;
  softRates: Record<SoftCheck, number>;
  byCategory: Record<string, { total: number; passed: number }>;
  validationPassByStyle: Record<string, { total: number; passed: number }>;
  regenerationsTotal: number;
  aiCallsTotal: number;
  inputTokensTotal: number;
  outputTokensTotal: number;
  latencyMs: { p50: number; p90: number; max: number };
  errorCodes: Record<string, number>;
}

interface Counters { aiCalls: number; inputTokens: number; outputTokens: number }
const usageScope = new AsyncLocalStorage<Counters>();

/** Counts each logical pipeline call against the scenario that made it. */
class CountingProvider implements AIProvider {
  constructor(private inner: AIProvider) {}
  get id() { return this.inner.id; }
  get model() { return this.inner.model; }
  get isLive() { return this.inner.isLive; }
  generateObject<T>(request: GenerateObjectRequest<T>): Promise<T> {
    const counters = usageScope.getStore();
    if (counters) counters.aiCalls += 1;
    return this.inner.generateObject(request);
  }
}

export interface RunOptions {
  concurrency?: number;
  onProgress?: (run: ScenarioRun, done: number, total: number) => void;
}

export async function runEvaluation(provider: AIProvider, scenarios: Scenario[], options: RunOptions = {}): Promise<EvaluationReport> {
  const startedAt = new Date().toISOString();
  const counting = new CountingProvider(provider);
  const unsubscribe = onUsage((event) => {
    const counters = usageScope.getStore();
    if (!counters) return;
    counters.inputTokens += event.inputTokens ?? 0;
    counters.outputTokens += event.outputTokens ?? 0;
  });

  const runs: ScenarioRun[] = new Array(scenarios.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < scenarios.length) {
      const index = next++;
      const scenario = scenarios[index];
      const counters: Counters = { aiCalls: 0, inputTokens: 0, outputTokens: 0 };
      const started = Date.now();
      let result: TranslationResult | null = null;
      let error: string | null = null;
      try {
        result = await usageScope.run(counters, () =>
          runTranslationPipeline(counting, TranslateRequestSchema.parse({ text: scenario.text, situation: scenario.situation ?? "" })),
        );
      } catch (err) {
        error = err instanceof AIError ? `${err.code}: ${err.message}` : err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      }
      const run: ScenarioRun = {
        scenario, result, error,
        score: result ? scoreResult(scenario, result) : null,
        durationMs: Date.now() - started,
        ...counters,
      };
      runs[index] = run;
      done += 1;
      options.onProgress?.(run, done, scenarios.length);
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 2, scenarios.length)) }, worker));
  } finally {
    unsubscribe();
  }

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    provider: provider.id,
    model: provider.model,
    isDemo: !provider.isLive,
    runs,
    summary: summarise(runs),
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

export function summarise(runs: ScenarioRun[]): EvaluationSummary {
  const scored = runs.filter((r) => r.score);
  const rate = (pick: (s: ScenarioScore) => boolean) => (scored.length ? scored.filter((r) => pick(r.score!)).length / scored.length : 0);

  const hardRates = Object.fromEntries(HARD_CHECKS.map((c) => [c, rate((s) => s.hard[c])])) as Record<HardCheck, number>;
  const softRates = Object.fromEntries(SOFT_CHECKS.map((c) => [c, rate((s) => s.soft[c])])) as Record<SoftCheck, number>;

  const byCategory: EvaluationSummary["byCategory"] = {};
  for (const run of runs) {
    const entry = (byCategory[run.scenario.category] ??= { total: 0, passed: 0 });
    entry.total += 1;
    if (run.score?.passed) entry.passed += 1;
  }

  const validationPassByStyle: EvaluationSummary["validationPassByStyle"] = {};
  for (const run of scored) {
    for (const alt of run.result!.alternatives) {
      const entry = (validationPassByStyle[alt.style] ??= { total: 0, passed: 0 });
      entry.total += 1;
      if (alt.validation.passed) entry.passed += 1;
    }
  }

  const errorCodes: Record<string, number> = {};
  for (const run of runs) if (run.error) errorCodes[run.error.split(":")[0]] = (errorCodes[run.error.split(":")[0]] ?? 0) + 1;

  const durations = scored.map((r) => r.durationMs);
  return {
    total: runs.length,
    completed: scored.length,
    passed: scored.filter((r) => r.score!.passed).length,
    errors: runs.filter((r) => r.error).length,
    hardRates,
    softRates,
    byCategory,
    validationPassByStyle,
    regenerationsTotal: scored.reduce((n, r) => n + r.score!.regenerations, 0),
    aiCallsTotal: runs.reduce((n, r) => n + r.aiCalls, 0),
    inputTokensTotal: runs.reduce((n, r) => n + r.inputTokens, 0),
    outputTokensTotal: runs.reduce((n, r) => n + r.outputTokens, 0),
    latencyMs: { p50: percentile(durations, 50), p90: percentile(durations, 90), max: Math.max(0, ...durations) },
    errorCodes,
  };
}
