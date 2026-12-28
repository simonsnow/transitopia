import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { checkResponse, retrying } from "../src/download.ts";

let server: Server | undefined;
afterEach(() => server?.close());

/** A server answering each request with the next status (0: drops the connection), then 200. */
async function serve(statuses: number[]) {
  let requests = 0;
  server = createServer((req, res) => {
    const status = statuses[requests++] ?? 200;
    if (status === 0) req.socket.destroy();
    else res.writeHead(status, { Connection: "close" }).end("body");
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/a.poly`, requests: () => requests };
}

const get = (url: string) =>
  retrying(
    url,
    async () => {
      const res = await fetch(url);
      checkResponse(url, res);
      return res.text();
    },
    1,
  );

test("rides out dropped connections and 5xx", async () => {
  const s = await serve([0, 503, 429]);
  expect(await get(s.url)).toBe("body");
  expect(s.requests()).toBe(4);
});

test("gives up at once on a 404, naming the URL", async () => {
  const s = await serve([404]);
  await expect(get(s.url)).rejects.toThrow(`${s.url}: HTTP 404`);
  expect(s.requests()).toBe(1);
});

test("gives up after five attempts, naming the URL and the cause", async () => {
  const s = await serve(Array<number>(9).fill(0));
  await expect(get(s.url)).rejects.toThrow(`${s.url}: fetch failed (`);
  expect(s.requests()).toBe(5);
});
