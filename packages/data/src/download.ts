// Retrying downloads. Geofabrik's server sometimes answers 502/503 or refuses connections for a few
// minutes, which the GitHub Actions builds (basemap, cycling) have to ride out.

import { log } from "./paths.ts";

/** Attempts per download, and the pause before each retry (doubling). */
const DOWNLOAD_ATTEMPTS = 5;
const RETRY_PAUSE_MS = 60_000;

/** An HTTP error that trying again won't fix (4xx but 408 and 429). */
class PermanentHttpError extends Error {}

/** Throw unless the response is OK: an error `retrying` tries again after only if that may help. */
export function checkResponse(url: string, res: Response) {
  if (res.ok) return;
  const msg = `${url}: HTTP ${res.status}`;
  const transient =
    res.status >= 500 || res.status === 408 || res.status === 429;
  throw transient ? new Error(msg) : new PermanentHttpError(msg);
}

/** An error in one line: fetch's "fetch failed" says why only in its cause's code (ECONNREFUSED). */
function describe(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = e.cause;
  if (!(cause instanceof Error)) return e.message;
  const code = (cause as { code?: unknown }).code;
  return `${e.message} (${typeof code === "string" ? code : cause.message})`;
}

/**
 * Run a download of `url`, retrying failures that may pass (network, 5xx, a broken or changed
 * file). The error it gives up with names the URL.
 */
export async function retrying<T>(
  url: string,
  attemptDownload: () => Promise<T>,
  pauseMs = RETRY_PAUSE_MS,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await attemptDownload();
    } catch (e) {
      const why = describe(e);
      const message = why.includes(url) ? why : `${url}: ${why}`;
      if (e instanceof PermanentHttpError || attempt >= DOWNLOAD_ATTEMPTS)
        throw new Error(message, { cause: e });
      const pause = pauseMs * 2 ** (attempt - 1);
      log(
        `${message}; attempt ${attempt} of ${DOWNLOAD_ATTEMPTS}, trying again in ${pause / 1000} s`,
      );
      await new Promise((r) => setTimeout(r, pause));
    }
  }
}
