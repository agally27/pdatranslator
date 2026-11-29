import { AsyncLocalStorage } from "node:async_hooks";
import { TranslateRequestSchema } from "../../src/lib/ai/schemas/translation.schema";
import { runTranslationPipeline } from "../../src/lib/ai/translation/pipeline";
import { AIError, type AIProvider, type GenerateObjectRequest } from "../../src/lib/ai/types";
import { onUsage } from "../../src/lib/ai/usage";
import type { TranslationResult } from "../../src/lib/types";
import type { Scenario } from "../../tests/quality/scenarios";
import { estimateCostUsd } from "./prices";
import { HARD_CHECKS, SOFT_CHECKS, scoreResult, type HardCheck, type ScenarioScore, type SoftCheck } from "./score";

export interface ScenarioRun {
  scenario: Scenario;
  result: TranslationResult | null;
  score: ScenarioScore | null;
  error: string | null;
  /** Time until the whole translation was finished and checked. */
  durationMs: number;
  /** Time until the demand analysis was ready to show (the first visible result). */
  analysisMs: number | null;
  /** Time until the six draft alternatives were ready to show. */
  draftMs: number | null;
  /** Estimated cost in US dollars; null if any call used a model without a known price. */
  costUsd: number | null;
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
  firstResultMs: { p50: number; p90: number; max: number };
  alternativesShownMs: { p50: number; p90: number; max: number };
  /** Mean estimated cost per translation in US dollars; null if any price was unknown. */
  costPerTranslationUsd: number | null;
  errorCodes: Record<string, number>;
}

interface Counters { aiCalls: number; inputTokens: number; outputTokens: number; costUsd: number | null }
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

async function runOne(provider: AIProvider, counting: AIProvider, scenario: Scenario): Promise<ScenarioRun> {
  const counters: Counters = { aiCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: provider.isLive ? 0 : null };
  const started = Date.now();
  let analysisMs: number | null = null;
  let draftMs: number | null = null;
  let result: TranslationResult | null = null;
  let error: string | null = null;
  try {
    result = await usageScope.run(counters, () =>
      runTranslationPipeline(counting, TranslateRequestSchema.parse({ text: scenario.text, situation: scenario.situation ?? "" }), {
        onProgress: (event) => {
          if (event.stage === "analysis" && analysisMs === null) analysisMs = Date.now() - started;
          if (event.stage === "draft" && draftMs === null) draftMs = Date.now() - started;
        },
      }),
    );
  } catch (err) {
    error = err instanceof AIError ? `${err.code}: ${err.message}` : err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }
  return {
    scenario, result, error,
    score: result ? scoreResult(scenario, result) : null,
    durationMs: Date.now() - started,
    analysisMs,
    draftMs,
    ...counters,
  };
}

function trackUsage(): () => void {
  return onUsage((event) => {
    const counters = usageScope.getStore();
    if (!counters) return;
    counters.inputTokens += event.inputTokens ?? 0;
    counters.outputTokens += event.outputTokens ?? 0;
    const cost = estimateCostUsd(event.model, event.speed, event.inputTokens ?? 0, event.outputTokens ?? 0);
    counters.costUsd = cost === null || counters.costUsd === null ? null : counters.costUsd + cost;
  });
}

async function runPool<T>(items: T[], concurrency: number, work: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await work(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
}

function buildReport(provider: AIProvider, startedAt: string, runs: ScenarioRun[]): EvaluationReport {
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

export async function runEvaluation(provider: AIProvider, scenarios: Scenario[], options: RunOptions = {}): Promise<EvaluationReport> {
  const startedAt = new Date().toISOString();
  const counting = new CountingProvider(provider);
  const unsubscribe = trackUsage();
  const runs: ScenarioRun[] = new Array(scenarios.length);
  let done = 0;
  try {
    await runPool(scenarios.map((scenario, index) => ({ scenario, index })), options.concurrency ?? 2, async ({ scenario, index }) => {
      const run = await runOne(provider, counting, scenario);
      runs[index] = run;
      done += 1;
      options.onProgress?.(run, done, scenarios.length);
    });
  } finally {
    unsubscribe();
  }
  return buildReport(provider, startedAt, runs);
}

export interface Variant {
  label: string;
  provider: AIProvider;
}

export interface ComparisonReport {
  startedAt: string;
  variants: { label: string; report: EvaluationReport }[];
}

/**
 * Runs every scenario under each variant in the same run, alternating the order
 * per scenario, so differences in service speed over time affect all variants alike.
 */
export async function runComparison(
  variants: Variant[],
  scenarios: Scenario[],
  options: { concurrency?: number; onProgress?: (label: string, run: ScenarioRun, done: number, total: number) => void } = {},
): Promise<ComparisonReport> {
  const startedAt = new Date().toISOString();
  const counting = variants.map((v) => new CountingProvider(v.provider));
  const runs: ScenarioRun[][] = variants.map(() => new Array(scenarios.length));
  const tasks: { scenario: Scenario; index: number; variant: number }[] = [];
  scenarios.forEach((scenario, index) => {
    for (let k = 0; k < variants.length; k++) tasks.push({ scenario, index, variant: (index + k) % variants.length });
  });
  const unsubscribe = trackUsage();
  let done = 0;
  try {
    await runPool(tasks, options.concurrency ?? 2, async ({ scenario, index, variant }) => {
      const run = await runOne(variants[variant].provider, counting[variant], scenario);
      runs[variant][index] = run;
      done += 1;
      options.onProgress?.(variants[variant].label, run, done, tasks.length);
    });
  } finally {
    unsubscribe();
  }
  return {
    startedAt,
    variants: variants.map((v, i) => ({ label: v.label, report: buildReport(v.provider, startedAt, runs[i]) })),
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
  const spread = (values: number[]) => ({ p50: percentile(values, 50), p90: percentile(values, 90), max: Math.max(0, ...values) });
  const costs = scored.map((r) => r.costUsd);
  const costPerTranslationUsd = costs.length > 0 && costs.every((c) => c !== null) ? costs.reduce((n, c) => n + (c as number), 0) / costs.length : null;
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
    latencyMs: spread(durations),
    firstResultMs: spread(scored.map((r) => r.analysisMs).filter((v): v is number => v !== null)),
    alternativesShownMs: spread(scored.map((r) => r.draftMs).filter((v): v is number => v !== null)),
    costPerTranslationUsd,
    errorCodes,
  };
}
