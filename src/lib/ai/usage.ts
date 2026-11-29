import { logger } from "@/lib/logger";

export interface UsageEvent {
  provider: string;
  model: string;
  task: string;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  /** "fast" when Anthropic fast mode served the request. */
  speed?: string;
  ok: boolean;
  errorCode?: string;
}

type UsageListener = (event: UsageEvent) => void;
const listeners = new Set<UsageListener>();

/**
 * Subscribe to usage events (used by the evaluation script to total tokens).
 * Returns an unsubscribe function.
 */
export function onUsage(listener: UsageListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Usage logging: provider, model, task, token counts and duration only.
 * No prompt or response content is ever logged.
 */
export function logUsage(fields: UsageEvent) {
  logger.info("ai.usage", { ...fields });
  for (const listener of listeners) {
    try {
      listener(fields);
    } catch {
      /* a listener must never break an AI call */
    }
  }
}
