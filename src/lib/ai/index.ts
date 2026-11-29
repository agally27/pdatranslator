import { describeModels, serverConfig, type StageSettings } from "@/lib/config";
import { withRetry } from "./json";
import { AnthropicProvider } from "./providers/anthropic";
import { MockProvider } from "./providers/mock";
import { OpenAIProvider } from "./providers/openai";
import type { AIProvider, AITask, GenerateObjectRequest } from "./types";

/** Wraps a live provider so a malformed response is retried once. */
class RetryingProvider implements AIProvider {
  constructor(private inner: AIProvider) {}
  get id() { return this.inner.id; }
  get model() { return this.inner.model; }
  get isLive() { return this.inner.isLive; }
  generateObject<T>(request: GenerateObjectRequest<T>): Promise<T> {
    return withRetry(() => this.inner.generateObject(request), 1);
  }
}

/** The steps that analyse and check wording. Everything else (writing, refining, the specialist) uses the writing settings. */
export const ANALYSIS_TASKS = new Set<AITask>(["intent", "demands", "validate"]);

/** Sends analysis steps and writing steps to differently configured providers. */
export class StageRoutingProvider implements AIProvider {
  readonly model: string;
  constructor(private writing: AIProvider, private analysis: AIProvider, label: string) {
    this.model = label;
  }
  get id() { return this.writing.id; }
  get isLive() { return this.writing.isLive; }
  generateObject<T>(request: GenerateObjectRequest<T>): Promise<T> {
    return (ANALYSIS_TASKS.has(request.task) ? this.analysis : this.writing).generateObject(request);
  }
}

/**
 * Returns the configured AI provider. Features depend only on the `AIProvider`
 * interface, so switching provider, model, effort or speed is an environment change:
 * AI_MODEL / AI_EFFORT / AI_SPEED for writing, AI_ANALYSIS_MODEL / AI_ANALYSIS_EFFORT /
 * AI_ANALYSIS_SPEED for analysis and checking (each defaults to the writing value).
 */
export function getAIProvider(config = serverConfig()): AIProvider {
  let make: ((stage: StageSettings) => AIProvider) | null = null;
  if (config.provider === "anthropic" && config.anthropicApiKey) {
    const apiKey = config.anthropicApiKey;
    make = (stage) => new RetryingProvider(new AnthropicProvider({ apiKey, model: stage.model, effort: stage.effort, speed: stage.speed, timeoutMs: config.timeoutMs }));
  } else if (config.provider === "openai" && config.openaiApiKey) {
    const apiKey = config.openaiApiKey;
    make = (stage) => new RetryingProvider(new OpenAIProvider({ apiKey, model: stage.model, timeoutMs: config.timeoutMs }));
  }
  if (!make) return new MockProvider();

  const writing = make(config.writing);
  const same =
    config.analysis.model === config.writing.model &&
    config.analysis.effort === config.writing.effort &&
    config.analysis.speed === config.writing.speed;
  return same ? writing : new StageRoutingProvider(writing, make(config.analysis), describeModels(config.writing, config.analysis));
}

export * from "./types";
