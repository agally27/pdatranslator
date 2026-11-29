/**
 * Anthropic prices per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing.md
 * and the Fast Mode page, checked 29 November 2026. Re-check before relying on
 * cost figures: prices change. Used only to estimate cost in evaluation reports.
 */
export const PRICES_CHECKED = "29 November 2026";

const PRICES: { match: RegExp; fast?: boolean; input: number; output: number }[] = [
  { match: /^claude-opus-5-5/, fast: true, input: 8, output: 40 },
  { match: /^claude-opus-5-5/, input: 4, output: 20 },
  { match: /^claude-sonnet-5-5/, input: 2, output: 10 },
  // Haiku 5.5: prompts up to 100,000 tokens (translation prompts are far below that).
  { match: /^claude-haiku-5-5/, input: 0.1, output: 0.5 },
];

/** Estimated cost in US dollars, or null when the model's price isn't in the table. */
export function estimateCostUsd(model: string, speed: string | undefined, inputTokens: number, outputTokens: number): number | null {
  const fast = speed === "fast";
  const price = PRICES.find((p) => p.match.test(model) && Boolean(p.fast) === fast);
  if (!price) return null;
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}
