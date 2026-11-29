import { STYLE_META, type StyleId } from "../../src/lib/types";
import { PRICES_CHECKED } from "./prices";
import type { ComparisonReport, EvaluationReport } from "./run";
import { CHECK_DESCRIPTIONS, HARD_CHECKS, SOFT_CHECKS } from "./score";

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const usd = (value: number | null) => (value === null ? "unknown (demo engine or unpriced model)" : `$${value.toFixed(value < 0.1 ? 4 : 3)}`);

/** Markdown summary for the owner. */
export function renderSummary(report: EvaluationReport): string {
  const s = report.summary;
  const lines: string[] = [];
  lines.push(`# Translation quality evaluation`);
  lines.push("");
  lines.push(`- **Provider / model:** ${report.provider} / ${report.model}${report.isDemo ? " (built-in demo engine – not a live model)" : ""}`);
  lines.push(`- **Run:** ${report.startedAt} → ${report.finishedAt}`);
  lines.push(`- **Scenarios:** ${s.total} (completed ${s.completed}, errors ${s.errors})`);
  lines.push(`- **Passed all hard checks:** ${s.passed} of ${s.completed} (${pct(s.completed ? s.passed / s.completed : 0)})`);
  lines.push(`- **First result on screen (demand analysis):** median ${secs(s.firstResultMs.p50)}, slowest 1 in 10 ${secs(s.firstResultMs.p90)}`);
  lines.push(`- **Six alternatives on screen:** median ${secs(s.alternativesShownMs.p50)}, slowest 1 in 10 ${secs(s.alternativesShownMs.p90)}`);
  lines.push(`- **Fully finished and checked:** median ${secs(s.latencyMs.p50)}, slowest 1 in 10 ${secs(s.latencyMs.p90)}, slowest ${secs(s.latencyMs.max)}`);
  lines.push(`- **Estimated cost per translation:** ${usd(s.costPerTranslationUsd)}${s.costPerTranslationUsd === null ? "" : ` (prices checked ${PRICES_CHECKED})`}`);
  lines.push(`- **AI calls:** ${s.aiCallsTotal} (${s.completed ? (s.aiCallsTotal / s.total).toFixed(1) : 0} per scenario), regenerated alternatives: ${s.regenerationsTotal}`);
  lines.push(`- **Tokens:** ${s.inputTokensTotal.toLocaleString("en-GB")} input, ${s.outputTokensTotal.toLocaleString("en-GB")} output`);
  lines.push("");
  lines.push("> Automated checks are proxies for quality. They are not clinical validation and do not replace review by people with PDA expertise. Use `review.csv` for human rating.");
  lines.push("");
  lines.push("## Hard checks (decide pass/fail)");
  lines.push("");
  lines.push("| Check | Pass rate |");
  lines.push("| --- | --- |");
  for (const c of HARD_CHECKS) lines.push(`| ${CHECK_DESCRIPTIONS[c]} | ${pct(s.hardRates[c])} |`);
  lines.push("");
  lines.push("## Soft checks (reported only)");
  lines.push("");
  lines.push("| Check | Rate |");
  lines.push("| --- | --- |");
  for (const c of SOFT_CHECKS) lines.push(`| ${CHECK_DESCRIPTIONS[c]} | ${pct(s.softRates[c])} |`);
  lines.push("");
  lines.push("## By category");
  lines.push("");
  lines.push("| Category | Passed |");
  lines.push("| --- | --- |");
  for (const [category, v] of Object.entries(s.byCategory)) lines.push(`| ${category} | ${v.passed} / ${v.total} |`);
  lines.push("");
  lines.push("## Validation pass rate by approach");
  lines.push("");
  lines.push("| Approach | Passed validation |");
  lines.push("| --- | --- |");
  for (const [style, v] of Object.entries(s.validationPassByStyle)) lines.push(`| ${STYLE_META[style as StyleId]?.label ?? style} | ${v.passed} / ${v.total} |`);

  const failing = report.runs.filter((r) => r.error || (r.score && !r.score.passed));
  lines.push("");
  lines.push(`## Failing scenarios (${failing.length})`);
  lines.push("");
  if (failing.length === 0) lines.push("None.");
  for (const run of failing) {
    lines.push(`### ${run.scenario.id} – “${run.scenario.text}”`);
    if (run.error) lines.push(`- Error: ${run.error}`);
    for (const problem of run.score?.problems ?? []) lines.push(`- ${problem}`);
    lines.push("");
  }

  const missing = report.runs.filter((r) => r.score && r.score.missingTriggers.length > 0);
  if (missing.length > 0) {
    lines.push(`## Demand types not found (soft, ${missing.length} scenarios)`);
    lines.push("");
    for (const run of missing) lines.push(`- ${run.scenario.id}: expected ${run.score!.missingTriggers.join(", ")}; found ${run.result!.demandAnalysis.triggers.map((t) => t.type).join(", ") || "none"}`);
    lines.push("");
  }
  if (Object.keys(s.errorCodes).length > 0) {
    lines.push("## Errors by type");
    lines.push("");
    for (const [code, count] of Object.entries(s.errorCodes)) lines.push(`- ${code}: ${count}`);
  }
  return `${lines.join("\n").trim()}\n`;
}

function csvCell(value: string | number): string {
  const text = String(value);
  // Neutralise spreadsheet formula injection, then quote.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * One row per alternative, with empty columns for human reviewers to rate.
 * Open in Excel, Google Sheets or Numbers.
 */
export function renderReviewCsv(report: EvaluationReport): string {
  const header = [
    "scenario_id", "category", "original", "demand_level", "approach", "alternative", "explanation",
    "auto_validation", "auto_issues",
    "reviewer_keeps_intention_1to5", "reviewer_less_pressure_1to5", "reviewer_natural_1to5", "reviewer_safe_yes_no", "reviewer_notes",
  ];
  const rows = [header.map(csvCell).join(",")];
  for (const run of report.runs) {
    if (!run.result) continue;
    for (const alt of run.result.alternatives) {
      rows.push(
        [
          run.scenario.id, run.scenario.category, run.scenario.text, run.result.demandAnalysis.level,
          STYLE_META[alt.style].label, alt.text, alt.explanation,
          alt.validation.passed ? "passed" : "failed", alt.validation.issues.join("; "),
          "", "", "", "", "",
        ].map(csvCell).join(","),
      );
    }
  }
  return `${rows.join("\n")}\n`;
}

/** Side-by-side comparison of setups that ran on the same scenarios in the same run. */
export function renderComparison(comparison: ComparisonReport): string {
  const lines: string[] = [];
  const v = comparison.variants;
  lines.push("# Setup comparison");
  lines.push("");
  lines.push(`Run started ${comparison.startedAt}. Every scenario ran under each setup, alternating the order, in the same run.`);
  lines.push("");
  lines.push(`| | ${v.map((x) => x.label).join(" | ")} |`);
  lines.push(`| --- | ${v.map(() => "---").join(" | ")} |`);
  const row = (label: string, pick: (r: EvaluationReport) => string) => lines.push(`| ${label} | ${v.map((x) => pick(x.report)).join(" | ")} |`);
  row("Model", (r) => r.model);
  row("Passed all hard checks", (r) => `${r.summary.passed} / ${r.summary.completed}${r.summary.errors ? ` (${r.summary.errors} errors)` : ""}`);
  row("First result on screen, median", (r) => secs(r.summary.firstResultMs.p50));
  row("First result on screen, slowest 1 in 10", (r) => secs(r.summary.firstResultMs.p90));
  row("Alternatives on screen, median", (r) => secs(r.summary.alternativesShownMs.p50));
  row("Fully finished, median", (r) => secs(r.summary.latencyMs.p50));
  row("Fully finished, slowest 1 in 10", (r) => secs(r.summary.latencyMs.p90));
  row("Estimated cost per translation", (r) => usd(r.summary.costPerTranslationUsd));
  row("Alternatives rewritten", (r) => String(r.summary.regenerationsTotal));
  row("AI calls", (r) => String(r.summary.aiCallsTotal));
  lines.push("");
  lines.push("## Notes");
  lines.push("");
  lines.push("- A small sample is indicative only. Differences of a second or two can be normal variation; run the same comparison again before deciding.");
  lines.push("- Passing the automated checks is not the same as wording being good. Compare the `review.csv` files for each setup side by side before switching.");
  lines.push(`- Costs are estimates from token counts and Anthropic's published prices (checked ${PRICES_CHECKED}).`);
  return `${lines.join("\n")}\n`;
}
