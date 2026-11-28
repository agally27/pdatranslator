import { describe, expect, it, vi } from "vitest";
import { KeywordRetriever, VectorRetriever } from "@/lib/ai/specialist/retrieval";

function setup() {
  vi.stubEnv("OPENAI_API_KEY", "sk-test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "sb_publishable_test");
}

describe("vector retrieval", () => {
  it("sends the Supabase key only as apikey, never as a Bearer token", async () => {
    vi.resetModules();
    setup();
    const { VectorRetriever: Retriever } = await import("@/lib/ai/specialist/retrieval");
    const calls: [string, RequestInit][] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      if (url.includes("openai.com")) return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }));
      return new Response(JSON.stringify([{ slug: "working-with-school" }]));
    });
    const passages = await new Retriever(new KeywordRetriever(), fetchImpl as unknown as typeof fetch).retrieve("school", 3);
    expect(passages.map((p) => p.slug)).toEqual(["working-with-school"]);

    const [rpcUrl, rpcInit] = calls.find(([url]) => url.includes("/rpc/"))!;
    expect(rpcUrl).toBe("https://example.supabase.co/rest/v1/rpc/match_knowledge_articles");
    const headers = rpcInit.headers as Record<string, string>;
    expect(headers.apikey).toBe("sb_publishable_test");
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain("authorization");
  });

  it("falls back to keyword search when the database call fails", async () => {
    vi.resetModules();
    setup();
    const { VectorRetriever: Retriever } = await import("@/lib/ai/specialist/retrieval");
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes("openai.com") ? new Response(JSON.stringify({ data: [{ embedding: [0.1] }] })) : new Response("nope", { status: 401 }),
    );
    const passages = await new Retriever(new KeywordRetriever(), fetchImpl as unknown as typeof fetch).retrieve("meltdowns", 3);
    expect(passages[0].slug).toBe("overwhelm-and-meltdowns");
  });

  it("uses keyword search when Supabase or OpenAI is not configured", async () => {
    const fetchImpl = vi.fn();
    const passages = await new VectorRetriever(new KeywordRetriever(), fetchImpl as unknown as typeof fetch).retrieve("transitions", 3);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(passages.length).toBeGreaterThan(0);
  });
});
