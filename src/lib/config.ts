/**
 * Central, typed access to environment configuration.
 * Server-only values are read lazily so this module is safe to import anywhere,
 * but only NEXT_PUBLIC_* values are ever available in the browser bundle.
 */

export type AIProviderId = "anthropic" | "openai" | "mock";

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() !== "" ? value.trim() : undefined;
}

// NEXT_PUBLIC_* must be referenced statically for Next.js to inline them.
const PUBLIC_SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() || undefined;
const PUBLIC_SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() || undefined;

export const publicConfig = {
  supabaseUrl: PUBLIC_SUPABASE_URL,
  supabaseAnonKey: PUBLIC_SUPABASE_ANON_KEY,
  /** True when Supabase Auth + Postgres are configured. Otherwise demo data mode. */
  get supabaseConfigured(): boolean {
    return Boolean(PUBLIC_SUPABASE_URL && PUBLIC_SUPABASE_ANON_KEY);
  },
};

export const DEFAULT_MODELS: Record<Exclude<AIProviderId, "mock">, string> = {
  anthropic: "claude-opus-5-5",
  openai: "gpt-4o",
};

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type Speed = "standard" | "fast";
const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** Model settings for one group of steps in the translation workflow. */
export interface StageSettings {
  model: string;
  effort: Effort;
  /** Anthropic fast mode: faster output at a higher price. */
  speed: Speed;
}

type EnvLookup = (name: string) => string | undefined;

export function resolveProviderId(lookup: EnvLookup = env): AIProviderId {
  const requested = lookup("AI_PROVIDER")?.toLowerCase();
  const hasAnthropic = Boolean(lookup("ANTHROPIC_API_KEY"));
  const hasOpenAI = Boolean(lookup("OPENAI_API_KEY"));
  if (requested === "mock") return "mock";
  if (requested === "anthropic") return hasAnthropic ? "anthropic" : "mock";
  if (requested === "openai") return hasOpenAI ? "openai" : "mock";
  if (hasAnthropic) return "anthropic";
  if (hasOpenAI) return "openai";
  return "mock";
}

function parseEffort(value: string | undefined, fallback: Effort): Effort {
  return value && (EFFORTS as string[]).includes(value) ? (value as Effort) : fallback;
}

function parseSpeed(value: string | undefined, fallback: Speed): Speed {
  return value === "fast" || value === "standard" ? value : fallback;
}

/**
 * Server configuration. `overrides` replace environment variables of the same
 * name – used by the evaluation script to compare settings side by side.
 */
export function serverConfig(overrides: Record<string, string> = {}) {
  const lookup: EnvLookup = (name) => {
    const value = overrides[name];
    return value !== undefined && value.trim() !== "" ? value.trim() : env(name);
  };
  const provider = resolveProviderId(lookup);
  const requested = lookup("AI_PROVIDER")?.toLowerCase();
  const model = provider === "mock" ? "demo-rules-v1" : lookup("AI_MODEL") ?? DEFAULT_MODELS[provider];
  const effort = parseEffort(lookup("AI_EFFORT"), "medium");
  const speed = parseSpeed(lookup("AI_SPEED"), "standard");
  // Writing: generating, refining and the specialist. Analysis: intent, demand analysis and validation.
  const writing: StageSettings = { model, effort, speed };
  const analysis: StageSettings = {
    model: provider === "mock" ? model : lookup("AI_ANALYSIS_MODEL") ?? model,
    effort: parseEffort(lookup("AI_ANALYSIS_EFFORT"), effort),
    speed: parseSpeed(lookup("AI_ANALYSIS_SPEED"), speed),
  };
  return {
    provider,
    /** Set when AI_PROVIDER names a live provider whose key is missing. */
    providerMisconfigured:
      (requested === "anthropic" || requested === "openai") && provider === "mock" ? requested : undefined,
    model,
    effort,
    writing,
    analysis,
    timeoutMs: Number(lookup("AI_TIMEOUT_MS") ?? 45000),
    anthropicApiKey: lookup("ANTHROPIC_API_KEY"),
    openaiApiKey: lookup("OPENAI_API_KEY"),
    transcriptionModel: env("OPENAI_TRANSCRIPTION_MODEL") ?? "gpt-transcribe",
    embeddingModel: env("OPENAI_EMBEDDING_MODEL") ?? "text-embedding-3-small",
    knowledgeRetrieval: (env("KNOWLEDGE_RETRIEVAL") ?? "keyword") as "keyword" | "vector",
    supabaseServiceRoleKey: env("SUPABASE_SERVICE_ROLE_KEY"),
    rateLimitPerMinute: Number(env("RATE_LIMIT_PER_MINUTE") ?? 20),
    logLevel: (env("LOG_LEVEL") ?? "info") as "debug" | "info" | "warn" | "error",
  };
}

/** Human-readable model description, e.g. "claude-opus-5-5 (analysis: claude-sonnet-5-5, low effort)". */
export function describeModels(writing: StageSettings, analysis: StageSettings): string {
  const label = (s: StageSettings) => `${s.model}${s.speed === "fast" ? " fast" : ""}`;
  const base = label(writing);
  if (label(analysis) === base && analysis.effort === writing.effort) return base;
  return `${base} (analysis: ${label(analysis)}${analysis.effort !== writing.effort ? `, ${analysis.effort} effort` : ""})`;
}

/** Non-secret status summary, safe to return to the browser. */
export function configStatus() {
  const c = serverConfig();
  return {
    dataMode: publicConfig.supabaseConfigured ? ("supabase" as const) : ("demo" as const),
    ai: {
      provider: c.provider,
      model: describeModels(c.writing, c.analysis),
      live: c.provider !== "mock",
      misconfigured: c.providerMisconfigured ?? null,
    },
    transcription: {
      live: Boolean(c.openaiApiKey),
      model: c.openaiApiKey ? c.transcriptionModel : "demo",
    },
    knowledgeRetrieval: c.knowledgeRetrieval,
    accountDeletion: publicConfig.supabaseConfigured ? Boolean(c.supabaseServiceRoleKey) : true,
  };
}

export type ConfigStatus = ReturnType<typeof configStatus>;
