import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClientError, postNdjson } from "@/lib/api-client";

function streamOf(chunks: string[], status = 200, contentType = "application/x-ndjson") {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { "Content-Type": contentType } });
}

afterEach(() => vi.unstubAllGlobals());

describe("postNdjson", () => {
  it("handles events split across network chunks and a final line without a newline", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => streamOf(['{"type":"progress","st', 'age":"analysis"}\n{"type":"pro', 'gress","stage":"draft"}\n{"type":"result","result":{"ok":true}}'])));
    const events: Record<string, unknown>[] = [];
    await postNdjson("/api/translate", { text: "x" }, (e) => events.push(e));
    expect(events).toEqual([
      { type: "progress", stage: "analysis" },
      { type: "progress", stage: "draft" },
      { type: "result", result: { ok: true } },
    ]);
    const init = (fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1];
    expect((init.headers as Record<string, string>).Accept).toBe("application/x-ndjson");
  });

  it("turns an error event into a friendly error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => streamOf(['{"type":"progress","stage":"analysis"}\n{"type":"error","error":{"code":"ai_timeout","message":"That took longer than expected."}}\n'])));
    const events: Record<string, unknown>[] = [];
    await expect(postNdjson("/api/translate", {}, (e) => events.push(e))).rejects.toMatchObject({ code: "ai_timeout", message: "That took longer than expected." });
    expect(events).toHaveLength(1);
  });

  it("reports a normal error response (e.g. rate limited) with its message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: "rate_limited", message: "Please wait a moment." } }), { status: 429 })));
    await expect(postNdjson("/api/translate", {}, () => {})).rejects.toBeInstanceOf(ApiClientError);
    await expect(postNdjson("/api/translate", {}, () => {})).rejects.toMatchObject({ status: 429, message: "Please wait a moment." });
  });
});
