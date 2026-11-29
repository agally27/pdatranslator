/**
 * Translation quality evaluation.
 *
 * Runs the scenario set in tests/quality/scenarios.ts through the full
 * translation pipeline with the configured AI provider and writes:
 *   report.json  – every result, score and timing
 *   summary.md   – pass rates, latency, tokens, failing scenarios
 *   review.csv   – one row per alternative, with columns for human rating
 *
 * Usage:
 *   npm run eval -- --demo                    # free: built-in demo engine
 *   npm run eval -- --limit 10                # shows the plan, makes no calls
 *   npm run eval -- --limit 10 --yes          # live run on 10 scenarios
 *   npm run eval -- --yes                     # live run on all scenarios
 *
 * Options:
 *   --demo               Use the demo engine instead of a live model (no cost)
 *   --yes                Confirm a live run (required: live runs cost money)
 *   --limit <n>          Only the first n selected scenarios
 *   --category <a,b>     Only these categories (e.g. safety,medical)
 *   --ids <a,b>          Only these scenario ids
 *   --concurrency <n>    Scenarios in parallel (default 2)
 *   --out <dir>          Output folder (default eval-results/<timestamp>-<provider>)
 *   --compare "<settings>"  Also run a different setup on the same scenarios, alternating
 *                        with the current one, and write comparison.md. Repeatable.
 *                        Settings are comma-separated KEY=value pairs from:
 *                        AI_MODEL, AI_EFFORT, AI_SPEED, AI_ANALYSIS_MODEL,
 *                        AI_ANALYSIS_EFFORT, AI_ANALYSIS_SPEED
 *                        e.g. --compare "AI_ANALYSIS_MODEL=claude-sonnet-5-5,AI_ANALYSIS_EFFORT=low"
 *
 * Keys are read from the environment, or from .env.local if present.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAIProvider } from "../src/lib/ai";
import { MockProvider } from "../src/lib/ai/providers/mock";
import { serverConfig } from "../src/lib/config";
import { SCENARIOS, type Scenario } from "../tests/quality/scenarios";
import { renderComparison, renderReviewCsv, renderSummary } from "./eval/report";
import { runComparison, runEvaluation, type Variant } from "./eval/run";

interface Args {
  demo: boolean;
  yes: boolean;
  limit?: number;
  categories?: string[];
  ids?: string[];
  concurrency: number;
  out?: string;
  compare: Record<string, string>[];
}

export const COMPARE_KEYS = ["AI_MODEL", "AI_EFFORT", "AI_SPEED", "AI_ANALYSIS_MODEL", "AI_ANALYSIS_EFFORT", "AI_ANALYSIS_SPEED"];

export function parseSettings(raw: string): Record<string, string> {
  const settings: Record<string, string> = {};
  for (const pair of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [key, ...rest] = pair.split("=");
    const value = rest.join("=").trim();
    if (!COMPARE_KEYS.includes(key.trim())) throw new Error(`--compare only accepts ${COMPARE_KEYS.join(", ")} (got "${key.trim()}")`);
    if (!value) throw new Error(`--compare setting ${key.trim()} needs a value`);
    settings[key.trim()] = value;
  }
  if (Object.keys(settings).length === 0) throw new Error("--compare needs at least one KEY=value setting");
  return settings;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { demo: false, yes: false, concurrency: 2, compare: [] };
  const value = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "--demo": args.demo = true; break;
      case "--yes": args.yes = true; break;
      case "--limit": args.limit = positiveInt(value(i, flag), flag); i++; break;
      case "--concurrency": args.concurrency = positiveInt(value(i, flag), flag); i++; break;
      case "--category": args.categories = value(i, flag).split(",").map((s) => s.trim()).filter(Boolean); i++; break;
      case "--ids": args.ids = value(i, flag).split(",").map((s) => s.trim()).filter(Boolean); i++; break;
      case "--out": args.out = value(i, flag); i++; break;
      case "--compare": args.compare.push(parseSettings(value(i, flag))); i++; break;
      case "--help": case "-h": throw new HelpRequested();
      default: throw new Error(`Unknown option ${flag}`);
    }
  }
  return args;
}

class HelpRequested extends Error {}

function positiveInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a whole number of 1 or more`);
  return n;
}

export function selectScenarios(all: Scenario[], args: Pick<Args, "categories" | "ids" | "limit">): Scenario[] {
  let selected = all;
  if (args.ids) {
    const unknown = args.ids.filter((id) => !all.some((s) => s.id === id));
    if (unknown.length) throw new Error(`Unknown scenario id(s): ${unknown.join(", ")}`);
    selected = selected.filter((s) => args.ids!.includes(s.id));
  }
  if (args.categories) {
    const known = new Set(all.map((s) => s.category));
    const unknown = args.categories.filter((c) => !known.has(c as Scenario["category"]));
    if (unknown.length) throw new Error(`Unknown category: ${unknown.join(", ")}. Known: ${[...known].join(", ")}`);
    selected = selected.filter((s) => args.categories!.includes(s.category));
  }
  return args.limit ? selected.slice(0, args.limit) : selected;
}

function loadEnvFile() {
  const loader = (process as unknown as { loadEnvFile?: (path: string) => void }).loadEnvFile;
  if (loader && existsSync(".env.local")) loader(".env.local");
}

async function main() {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof HelpRequested) {
      console.log("See the comment at the top of scripts/evaluate.ts, or docs/TESTING_GUIDE.md → Live evaluation.");
      return 0;
    }
    console.error(err instanceof Error ? err.message : err);
    return 2;
  }

  loadEnvFile();
  process.env.LOG_LEVEL ||= "warn";

  let scenarios: Scenario[];
  try {
    scenarios = selectScenarios(SCENARIOS, args);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return 2;
  }
  if (scenarios.length === 0) {
    console.error("No scenarios matched.");
    return 2;
  }

  const provider = args.demo ? new MockProvider() : getAIProvider();
  if (!args.demo && !provider.isLive) {
    const config = serverConfig();
    console.error(
      config.providerMisconfigured
        ? `AI_PROVIDER is "${config.providerMisconfigured}" but its API key is not set.`
        : "No AI key found. Set ANTHROPIC_API_KEY or OPENAI_API_KEY (in the environment or .env.local), or use --demo for a free dry run.",
    );
    return 2;
  }

  console.log(`Provider: ${provider.id} · model: ${provider.model}${provider.isLive ? "" : " (demo engine)"}`);
  console.log(`Scenarios: ${scenarios.length} · concurrency: ${args.concurrency}`);

  if (args.compare.length > 0 && args.demo) {
    console.error("--compare needs a live model; it can't be combined with --demo.");
    return 2;
  }
  const setups = 1 + args.compare.length;
  if (provider.isLive && !args.yes) {
    const low = scenarios.length * 4 * setups;
    const high = scenarios.length * 8 * setups;
    console.log("");
    console.log(`This live run makes roughly ${low}–${high} paid model calls (4 per scenario, more when alternatives are regenerated).`);
    console.log(`Nothing has been sent. Re-run with --yes to go ahead${args.limit ? "" : ", or add --limit 10 to try a small sample first"}.`);
    return 1;
  }

  const outDir = args.out ?? join("eval-results", `${new Date().toISOString().replace(/[:.]/g, "-")}-${provider.id}${setups > 1 ? "-compare" : ""}`);

  if (setups > 1) {
    const variants: Variant[] = [
      { label: "Current", provider },
      ...args.compare.map((settings) => ({
        label: Object.entries(settings).map(([k, v]) => `${k}=${v}`).join(", "),
        provider: getAIProvider(serverConfig(settings)),
      })),
    ];
    console.log(`Comparing ${variants.length} setups:`);
    for (const v of variants) console.log(`  ${v.label}: ${v.provider.model}`);
    const comparison = await runComparison(variants, scenarios, {
      concurrency: args.concurrency,
      onProgress: (label, run, done, total) => {
        const status = run.error ? "ERROR" : run.score!.passed ? "pass " : "FAIL ";
        console.log(`[${String(done).padStart(3)}/${total}] ${status} ${run.scenario.id.padEnd(14)} ${(run.durationMs / 1000).toFixed(1)}s  ${label}`);
      },
    });
    mkdirSync(outDir, { recursive: true });
    comparison.variants.forEach(({ report }, i) => {
      const dir = join(outDir, i === 0 ? "current" : `setup-${i}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "report.json"), JSON.stringify(report, null, 2));
      writeFileSync(join(dir, "summary.md"), renderSummary(report));
      writeFileSync(join(dir, "review.csv"), renderReviewCsv(report));
    });
    writeFileSync(join(outDir, "comparison.md"), renderComparison(comparison));
    console.log("");
    for (const { label, report } of comparison.variants) {
      const s = report.summary;
      console.log(`${label}: passed ${s.passed}/${s.completed} · first result ${(s.firstResultMs.p50 / 1000).toFixed(1)}s · finished ${(s.latencyMs.p50 / 1000).toFixed(1)}s (median)`);
    }
    console.log(`Results written to ${outDir}/ (comparison.md, plus a folder per setup)`);
    return 0;
  }

  const report = await runEvaluation(provider, scenarios, {
    concurrency: args.concurrency,
    onProgress: (run, done, total) => {
      const status = run.error ? "ERROR" : run.score!.passed ? "pass " : "FAIL ";
      console.log(`[${String(done).padStart(3)}/${total}] ${status} ${run.scenario.id.padEnd(14)} ${(run.durationMs / 1000).toFixed(1)}s${run.error ? `  ${run.error}` : ""}`);
    },
  });

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(outDir, "summary.md"), renderSummary(report));
  writeFileSync(join(outDir, "review.csv"), renderReviewCsv(report));

  const s = report.summary;
  console.log("");
  console.log(`Passed all hard checks: ${s.passed}/${s.completed}${s.errors ? ` · errors: ${s.errors}` : ""}`);
  console.log(`Median ${(s.latencyMs.p50 / 1000).toFixed(1)}s · 90th percentile ${(s.latencyMs.p90 / 1000).toFixed(1)}s · ${s.aiCallsTotal} AI calls · ${s.inputTokensTotal + s.outputTokensTotal} tokens`);
  console.log(`Results written to ${outDir}/ (summary.md, review.csv, report.json)`);
  return 0;
}

// Run only when executed directly (not when imported by tests).
if (process.argv[1] && /evaluate\.ts$/.test(process.argv[1])) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
