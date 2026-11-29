import { NextResponse } from "next/server";
import { getAIProvider } from "@/lib/ai";
import { TranslateRequestSchema } from "@/lib/ai/schemas/translation.schema";
import { runTranslationPipeline } from "@/lib/ai/translation/pipeline";
import { assertSameOrigin, enforceRateLimit, ndjsonStream, parseJsonBody, requireUser, withApi } from "@/lib/api";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * POST /api/translate – runs the full multi-stage translation workflow. Stateless: nothing is stored server-side.
 *
 * With `Accept: application/x-ndjson` the response streams one JSON object per line as each step finishes:
 *   { type: "progress", stage: "analysis", ... }   intent and demand analysis
 *   { type: "progress", stage: "draft", ... }      alternatives written, validation still running (repeats if any are rewritten)
 *   { type: "result", result }                     the final, validated result
 *   { type: "error", error: { code, message } }    if something fails after streaming started
 * Otherwise it returns `{ result }` as plain JSON once everything is done.
 */
export const POST = withApi("translate", async (request) => {
  assertSameOrigin(request);
  const user = await requireUser(request);
  enforceRateLimit(user, "translate");
  const body = await parseJsonBody(request, TranslateRequestSchema);
  const provider = getAIProvider();

  if (request.headers.get("accept")?.includes("application/x-ndjson")) {
    return ndjsonStream("translate", async (send) => {
      const result = await runTranslationPipeline(provider, body, {
        onProgress: (event) => send({ type: "progress", ...event }),
      });
      send({ type: "result", result });
    });
  }

  const result = await runTranslationPipeline(provider, body);
  return NextResponse.json({ result });
});
