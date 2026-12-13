import { setTimeout as sleep } from "node:timers/promises";

interface FetchHeadersOptions {
  attempts?: number;
  headersTimeoutMs?: number;
  retryDelayMs?: number;
  onRetry?: (error: Error, attempt: number) => void;
}

/** Retry connection and response-header failures without timing out a large response body. */
export async function fetchHeaders(
  url: string,
  {
    attempts = 4,
    headersTimeoutMs = 30_000,
    retryDelayMs = 2_000,
    onRetry,
  }: FetchHeadersOptions = {},
): Promise<Response> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), headersTimeoutMs);
    let response: Response | undefined;
    let error: Error | undefined;
    try {
      response = await fetch(url, { signal: controller.signal });
    } catch (cause) {
      error = new Error(`${url}: ${String(cause)}`, { cause });
    } finally {
      clearTimeout(timer);
    }

    if (response) {
      if (response.ok) return response;
      await response.body?.cancel();
      error = new Error(`${url}: HTTP ${response.status}`);
      if (
        response.status !== 408
        && response.status !== 429
        && response.status < 500
      )
        throw error;
    }

    const failure = error ?? new Error(`${url}: no response`);
    if (attempt === attempts) throw failure;
    onRetry?.(failure, attempt);
    await sleep(retryDelayMs * attempt);
  }
  throw new Error(`${url}: no fetch attempts configured`);
}
