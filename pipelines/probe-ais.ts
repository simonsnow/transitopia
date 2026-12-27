// Probe Open Waters for the SeaBus fleet: record raw messages for a while, then summarise what
// the feed gives us (message types, report rates, timestamps, heading vs course, dimensions).
// Output: var/raw/ais-probe/<start>.ndjson (raw messages; no key).
//
//   npx tsx pipelines/probe-ais.ts [--minutes 30]

import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { RAW_DIR, log } from "@transitopia/data/paths.ts";
import { connectOpenWaters } from "@transitopia/server/rt/ais.ts";
import { openWatersApiKey } from "@transitopia/server/secrets.ts";

const FLEET: Record<string, string> = {
  "316011649": "Burrard Beaver",
  "316014621": "Burrard Pacific Breeze",
  "316028554": "Burrard Otter II",
  "316042365": "Burrard Chinook",
};

const args = process.argv.slice(2);
const minutes = Number(args[args.indexOf("--minutes") + 1] || 30);

const dir = join(RAW_DIR, "ais-probe");
await mkdir(dir, { recursive: true });
const out = join(
  dir,
  `${new Date().toISOString().replace(/[:.]/g, "-")}.ndjson`,
);

interface Msg {
  type: string;
  msg_type: string;
  mmsi: number;
  source: string;
  message: Record<string, unknown>;
}
const received: { at: number; msg: Msg }[] = [];
let lines: string[] = [];
const flush = async () => {
  if (!lines.length) return;
  const chunk = lines.join("");
  lines = [];
  await appendFile(out, chunk);
};

const ws = connectOpenWaters(openWatersApiKey());
const done = new Promise<void>((resolve) => {
  ws.addEventListener("open", () => {
    log(`Connected; recording ${minutes} min to ${out}`);
    ws.send(
      JSON.stringify({
        type: "subscribe",
        mmsi: Object.keys(FLEET).map(Number),
      }),
    );
  });
  ws.addEventListener("message", async (ev) => {
    const text =
      typeof ev.data === "string" ?
        ev.data
      : Buffer.from(await (ev.data as Blob).arrayBuffer()).toString("utf8");
    const at = Date.now();
    let msg: Msg;
    try {
      msg = JSON.parse(text);
    } catch {
      log(`Non-JSON message: ${text.slice(0, 200)}`);
      return;
    }
    if (msg.type !== "event") {
      log(`Server message: ${text.slice(0, 300)}`);
      return;
    }
    received.push({ at, msg });
    lines.push(JSON.stringify({ at, ...msg }) + "\n");
  });
  ws.addEventListener("error", (ev) =>
    log(`WebSocket error: ${(ev as ErrorEvent).message ?? "unknown"}`),
  );
  ws.addEventListener("close", (ev) => {
    log(`Closed: code ${ev.code} ${ev.reason}`);
    resolve();
  });
});
const flusher = setInterval(() => void flush(), 5000);
const stop = setTimeout(() => ws.close(), minutes * 60_000);
await done;
clearTimeout(stop);
clearInterval(flusher);
await flush();

// Summary.
const byMmsi = new Map<string, { at: number; msg: Msg }[]>();
for (const r of received) {
  const m = String(r.msg.mmsi);
  (byMmsi.get(m) ?? byMmsi.set(m, []).get(m)!).push(r);
}
log(`${received.length} messages`);
if (received[0]) log(`Sample: ${JSON.stringify(received[0].msg)}`);
const angle = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
for (const [mmsi, list] of byMmsi) {
  const types = new Map<string, number>();
  for (const r of list)
    types.set(r.msg.msg_type, (types.get(r.msg.msg_type) ?? 0) + 1);
  const pos = list
    .filter((r) => r.msg.msg_type === "PositionReport")
    .map((r) => r.msg.message);
  const times = list
    .filter((r) => r.msg.msg_type === "PositionReport")
    .map((r) => r.at);
  const gaps = times
    .slice(1)
    .map((t, i) => (t - times[i]!) / 1000)
    .sort((a, b) => a - b);
  const q = (p: number) =>
    gaps.length ? gaps[Math.floor(p * (gaps.length - 1))]!.toFixed(1) : "-";
  const moving = pos.filter(
    (p) => Number(p.Sog) > 3 && Number(p.TrueHeading) < 360,
  );
  const flips = moving.filter(
    (p) => angle(Number(p.Cog), Number(p.TrueHeading)) > 90,
  ).length;
  log(
    `${mmsi} ${FLEET[mmsi] ?? "(not in fleet)"}: ${[...types].map(([k, v]) => `${k}×${v}`).join(", ")}`,
  );
  log(
    `  position gaps s p10/p50/p90/max: ${q(0.1)}/${q(0.5)}/${q(0.9)}/${q(1)}; moving fixes ${moving.length}, heading opposite course in ${flips}`,
  );
  const statics = list.find((r) => r.msg.msg_type === "ShipStaticData");
  if (statics) log(`  static: ${JSON.stringify(statics.msg.message)}`);
  if (pos.length)
    log(`  last position report: ${JSON.stringify(pos[pos.length - 1])}`);
}
