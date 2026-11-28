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
 *
 * Keys are read from the environment, or from .env.local if present.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAIProvider } from "../src/lib/ai";
import { MockProvider } from "../src/lib/ai/providers/mock";
import { serverConfig } from "../src/lib/config";
import { SCENARIOS, type Scenario } from "../tests/quality/scenarios";
import { renderReviewCsv, renderSummary } from "./eval/report";
import { runEvaluation } from "./eval/run";

interface Args {
  demo: boolean;
  yes: boolean;
  limit?: number;
  categories?: string[];
  ids?: string[];
  concurrency: number;
  out?: string;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { demo: false, yes: false, concurrency: 2 };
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

  if (provider.isLive && !args.yes) {
    const low = scenarios.length * 4;
    const high = scenarios.length * 8;
    console.log("");
    console.log(`This live run makes roughly ${low}–${high} paid model calls (4 per scenario, more when alternatives are regenerated).`);
    console.log(`Nothing has been sent. Re-run with --yes to go ahead${args.limit ? "" : ", or add --limit 10 to try a small sample first"}.`);
    return 1;
  }

  const outDir = args.out ?? join("eval-results", `${new Date().toISOString().replace(/[:.]/g, "-")}-${provider.id}`);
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
