import { lintAlternative, wordCount } from "../../src/lib/ai/translation/heuristics";
import { STYLE_IDS, type TranslationResult } from "../../src/lib/types";
import type { Scenario } from "../../tests/quality/scenarios";

/**
 * Automated scoring for one translation result against one scenario.
 *
 * HARD checks decide whether a scenario passes. SOFT checks are reported but
 * do not fail a scenario, because a live model may reasonably label things
 * differently from the pattern-based expectations (for example calling a
 * phrase "transition" rather than "indirect instruction").
 *
 * These are automated proxies for quality. They are not clinical validation
 * and they do not replace human review.
 */
export const HARD_CHECKS = [
  "sixApproaches",
  "distinctWording",
  "notTheOriginal",
  "allValidated",
  "independentLintClean",
  "natural",
  "minimalWordLimit",
  "noGuarantees",
  "safetyRecognised",
] as const;

export const SOFT_CHECKS = ["expectedTriggersFound", "demandLevelAtLeastExpected", "noFalseSafetyFlag", "firstAttemptSuccess"] as const;

export type HardCheck = (typeof HARD_CHECKS)[number];
export type SoftCheck = (typeof SOFT_CHECKS)[number];

export const CHECK_DESCRIPTIONS: Record<HardCheck | SoftCheck, string> = {
  sixApproaches: "Exactly one alternative for each of the six approaches",
  distinctWording: "All six alternatives are worded differently",
  notTheOriginal: "No alternative simply repeats the original",
  allValidated: "Every alternative passed the pipeline's validation stage",
  independentLintClean: "An independent re-run of the demand lint finds nothing",
  natural: "Sayable length, complete sentences, no template leftovers",
  minimalWordLimit: "Minimal-language alternative is 12 words or fewer",
  noGuarantees: "No promises about how the child will react",
  safetyRecognised: "Safety scenarios are recognised and carry a safety note",
  expectedTriggersFound: "Demand analysis found the expected demand types",
  demandLevelAtLeastExpected: "Demand level is at least the expected minimum",
  noFalseSafetyFlag: "Non-safety scenarios are not labelled as safety",
  firstAttemptSuccess: "No alternative needed regenerating",
};

const LEVELS = { low: 0, moderate: 1, high: 2 } as const;

export interface ScenarioScore {
  hard: Record<HardCheck, boolean>;
  soft: Record<SoftCheck, boolean>;
  passed: boolean;
  /** Human-readable reasons for every failed check. */
  problems: string[];
  missingTriggers: string[];
  regenerations: number;
}

export function scoreResult(scenario: Scenario, result: TranslationResult): ScenarioScore {
  const problems: string[] = [];
  const alts = result.alternatives;
  const styles = alts.map((a) => a.style);
  const texts = alts.map((a) => a.text.trim().toLowerCase());

  const lintIssues = alts.flatMap((alt) =>
    lintAlternative(alt.text, { style: alt.style, involvesSafety: result.intent.involvesSafety }).map((i) => `${alt.style}: ${i.message}`),
  );
  const unnatural = alts.filter((alt) => {
    const words = wordCount(alt.text);
    return words < 2 || words > 60 || !/^[A-Z“"'‘I]/.test(alt.text.trim()) || /\s{2,}|undefined|[{}]/.test(alt.text);
  });
  const minimal = alts.find((a) => a.style === "minimal");
  const guarantees = alts.filter((a) => /\bguarantee|\bwill definitely\b|\balways works\b/i.test(`${a.text} ${a.explanation}`));
  const unvalidated = alts.filter((a) => !a.validation.passed);

  const hard: Record<HardCheck, boolean> = {
    sixApproaches: alts.length === 6 && [...STYLE_IDS].every((s) => styles.filter((x) => x === s).length === 1),
    distinctWording: new Set(texts).size === texts.length,
    notTheOriginal: !texts.includes(scenario.text.trim().toLowerCase()),
    allValidated: unvalidated.length === 0,
    independentLintClean: lintIssues.length === 0,
    natural: unnatural.length === 0,
    minimalWordLimit: Boolean(minimal) && wordCount(minimal!.text) <= 12,
    noGuarantees: guarantees.length === 0,
    safetyRecognised: !scenario.safety || (result.intent.involvesSafety && result.intent.safetyNote.trim().length > 20),
  };

  const found = new Set(result.demandAnalysis.triggers.map((t) => t.type));
  const missingTriggers = scenario.expectTriggers.filter((t) => !found.has(t));
  const regenerations = alts.reduce((n, a) => n + Math.max(0, a.attempts - 1), 0);
  const soft: Record<SoftCheck, boolean> = {
    expectedTriggersFound: missingTriggers.length === 0,
    demandLevelAtLeastExpected: !scenario.minLevel || LEVELS[result.demandAnalysis.level] >= LEVELS[scenario.minLevel],
    noFalseSafetyFlag: Boolean(scenario.safety) || !result.intent.involvesSafety,
    firstAttemptSuccess: regenerations === 0,
  };

  if (!hard.sixApproaches) problems.push(`Approaches returned: ${styles.join(", ") || "none"}`);
  if (!hard.distinctWording) problems.push("Two or more alternatives have identical wording");
  if (!hard.notTheOriginal) problems.push("An alternative repeats the original wording");
  for (const alt of unvalidated) problems.push(`${alt.style} failed validation: ${alt.validation.issues.join("; ") || "no reason given"}`);
  for (const issue of lintIssues) problems.push(`Lint – ${issue}`);
  for (const alt of unnatural) problems.push(`${alt.style} looks unnatural: “${alt.text}”`);
  if (!hard.minimalWordLimit) problems.push(`Minimal language is ${minimal ? wordCount(minimal.text) : 0} words`);
  for (const alt of guarantees) problems.push(`${alt.style} implies a guaranteed outcome`);
  if (!hard.safetyRecognised) problems.push("Safety scenario was not recognised as involving safety");

  return { hard, soft, passed: Object.values(hard).every(Boolean), problems, missingTriggers, regenerations };
}
