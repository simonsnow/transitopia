import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { fetchHeaders } from "../fetch-headers.ts";

afterEach(() => vi.unstubAllGlobals());

test("retries a failed connection and then returns the response", async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error("connection refused"))
    .mockResolvedValueOnce(new Response("ok"));
  vi.stubGlobal("fetch", fetch);
  const onRetry = vi.fn();

  const response = await fetchHeaders("https://example.test/data", {
    attempts: 2,
    retryDelayMs: 0,
    onRetry,
  });

  expect(await response.text()).toBe("ok");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(onRetry).toHaveBeenCalledOnce();
});

test("retries a stalled response header", async () => {
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      (_url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        ),
    )
    .mockResolvedValueOnce(new Response("ok"));
  vi.stubGlobal("fetch", fetch);

  const response = await fetchHeaders("https://example.test/data", {
    attempts: 2,
    headersTimeoutMs: 5,
    retryDelayMs: 0,
  });

  expect(await response.text()).toBe("ok");
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("does not abort a streaming body after headers arrive", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((_url, { signal }: { signal: AbortSignal }) => {
      const body = new ReadableStream({
        async start(controller) {
          signal.addEventListener("abort", () =>
            controller.error(signal.reason),
          );
          await sleep(15);
          if (signal.aborted) return;
          controller.enqueue(new TextEncoder().encode("ok"));
          controller.close();
        },
      });
      return Promise.resolve(new Response(body));
    }),
  );

  const response = await fetchHeaders("https://example.test/data", {
    headersTimeoutMs: 5,
  });

  expect(await response.text()).toBe("ok");
});

test("does not retry a permanent HTTP error", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetch);

  await expect(fetchHeaders("https://example.test/data")).rejects.toThrow(
    "HTTP 404",
  );
  expect(fetch).toHaveBeenCalledOnce();
});

test("retries a temporary HTTP error", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response("ok"));
  vi.stubGlobal("fetch", fetch);

  const response = await fetchHeaders("https://example.test/data", {
    attempts: 2,
    retryDelayMs: 0,
  });

  expect(await response.text()).toBe("ok");
  expect(fetch).toHaveBeenCalledTimes(2);
});
