/** Small fetch wrapper for the app's own API routes. Always resolves to a friendly error message on failure. */
export class ApiClientError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
    this.name = "ApiClientError";
  }
}

async function handle<T>(response: Response): Promise<T> {
  if (response.ok) return (await response.json()) as T;
  let code = "error";
  let message = "Something went wrong. Please try again.";
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    if (body.error?.message) message = body.error.message;
    if (body.error?.code) code = body.error.code;
  } catch {
    /* non-JSON error */
  }
  throw new ApiClientError(response.status, code, message);
}

export async function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiClientError(0, "network", "We couldn’t reach the server. Please check your connection and try again.");
  }
  return handle<T>(response);
}

export async function postForm<T>(url: string, form: FormData): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", body: form });
  } catch {
    throw new ApiClientError(0, "network", "We couldn’t reach the server. Please check your connection and try again.");
  }
  return handle<T>(response);
}

export function errorMessage(err: unknown): string {
  return err instanceof ApiClientError ? err.message : "Something went wrong. Please try again.";
}

/**
 * POSTs JSON and reads a newline-delimited JSON stream, calling onEvent for
 * each line. Resolves when the stream ends. An `{ type: "error" }` event is
 * turned into an ApiClientError with its user-facing message.
 */
export async function postNdjson(
  url: string,
  body: unknown,
  onEvent: (event: Record<string, unknown>) => void,
  signal?: AbortSignal,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiClientError(0, "network", "We couldn’t reach the server. Please check your connection and try again.");
  }
  if (!response.ok || !response.body) {
    await handle(response);
    throw new ApiClientError(response.status, "error", "Something went wrong. Please try again.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const dispatch = (line: string) => {
    if (!line.trim()) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return; // ignore a malformed line rather than failing the whole result
    }
    if (event.type === "error") {
      const error = (event.error ?? {}) as { code?: string; message?: string };
      throw new ApiClientError(500, error.code ?? "error", error.message ?? "Something went wrong. Please try again.");
    }
    onEvent(event);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        dispatch(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    dispatch(buffer + decoder.decode());
  } catch (err) {
    if (err instanceof ApiClientError) throw err;
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiClientError(0, "network", "The connection dropped before the translation finished. Please try again.");
  }
}
