import { describe, expect, it } from "vitest";
import { buildTranscriptionForm } from "@/lib/ai/transcription";

const audio = new Blob(["abc"], { type: "audio/webm" });

describe("transcription request body", () => {
  it("uses the languages list for gpt-transcribe and never sends the singular language field", () => {
    const form = buildTranscriptionForm(audio, "recording.webm", "gpt-transcribe");
    expect(form.get("model")).toBe("gpt-transcribe");
    expect(form.getAll("languages[]")).toEqual(["en"]);
    expect(form.has("language")).toBe(false);
    expect(form.has("response_format")).toBe(false);
    expect((form.get("file") as File).name).toBe("recording.webm");
  });

  it.each(["gpt-4o-mini-transcribe", "gpt-4o-transcribe", "whisper-1", "gpt-4o-mini-transcribe-2025-12-15"])(
    "keeps the older request shape for %s until it is retired",
    (model) => {
      const form = buildTranscriptionForm(audio, "recording.webm", model);
      expect(form.get("language")).toBe("en");
      expect(form.get("response_format")).toBe("json");
      expect(form.has("languages[]")).toBe(false);
    },
  );
});
