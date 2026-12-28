// Finds vehicles in a webcam image with YOLOX (Apache-2.0, https://github.com/Megvii-BaseDetection/YOLOX),
// an object detector trained on COCO, run on the CPU by ONNX Runtime. The model is downloaded once,
// into var/models/, and checked against the config's SHA-256 (feed.json → webcams.detector).

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InferenceSession } from "onnxruntime-node";
import { MODELS_DIR } from "@transitopia/data/paths.ts";
import type { Box, FindVehicles, WebcamsConfig } from "./webcams.ts";

type DetectorConfig = WebcamsConfig["detector"];

/** The model's input: a square this wide, the image in its top left and the rest grey. */
const INPUT_PX = 640;
const PAD_GREY = 114;
/** The model predicts one box per cell of a grid at each of these cell sizes. */
const STRIDES = [8, 16, 32];
/** COCO's classes: 80, after a box's 4 numbers and its objectness. */
const VALUES_PER_CELL = 85;
const FIRST_CLASS = 5;
/** Car, motorcycle, bus, truck. */
const VEHICLE_CLASSES = [2, 3, 5, 7];
/** One thread: the server's CPU is for the API first, and an image can wait. */
const THREADS = 1;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

export function vehicleFinder(cfg: DetectorConfig): FindVehicles {
  return async (jpeg, area) => {
    // Loaded when first used: only the leader needs them, and followers and tests don't.
    const { default: sharp } = await import("sharp");
    const { width, height } = await sharp(jpeg).metadata();
    const crop = {
      left: Math.floor(area.x1 * width),
      top: Math.floor(area.y1 * height),
      width: Math.ceil((area.x2 - area.x1) * width),
      height: Math.ceil((area.y2 - area.y1) * height),
    };
    crop.width = Math.min(crop.width, width - crop.left);
    crop.height = Math.min(crop.height, height - crop.top);
    // Only the area, enlarged to the model's input: far vehicles are a few pixels high in the whole.
    const { data, info } = await sharp(jpeg)
      .extract(crop)
      .removeAlpha()
      .toColourspace("srgb")
      .resize(INPUT_PX, INPUT_PX, { fit: "inside" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    let sum = 0;
    for (const v of data) sum += v;
    if (sum / data.length < cfg.minBrightness) return undefined;

    const ort = await import("onnxruntime-node");
    // Opened for each image and closed again: new ones are minutes apart, and it holds ~250 MB.
    const session: InferenceSession = await ort.InferenceSession.create(
      await loadModel(cfg),
      { intraOpNumThreads: THREADS, interOpNumThreads: THREADS },
    );
    const input = new ort.Tensor(
      "float32",
      toInput(data, info.width, info.height, info.channels),
      [1, 3, INPUT_PX, INPUT_PX],
    );
    const out = await session
      .run({ [session.inputNames[0]!]: input })
      .finally(() => session.release());
    const boxes = decode(
      out[session.outputNames[0]!]!.data as Float32Array,
      cfg.minScore,
      cfg.maxOverlap,
    );
    const x = (v: number) =>
      (crop.left + (v / info.width) * crop.width) / width;
    const y = (v: number) =>
      (crop.top + (v / info.height) * crop.height) / height;
    return boxes.map((b) => ({
      x1: x(b.x1),
      y1: y(b.y1),
      x2: x(b.x2),
      y2: y(b.y2),
    }));
  };
}

/** RGB pixels as the model takes them: blue, green and red planes, 0-255. */
function toInput(
  rgb: Buffer,
  width: number,
  height: number,
  channels: number,
): Float32Array {
  const plane = INPUT_PX * INPUT_PX;
  const out = new Float32Array(3 * plane).fill(PAD_GREY);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const from = (y * width + x) * channels;
      const to = y * INPUT_PX + x;
      for (let c = 0; c < 3; c++) out[c * plane + to] = rgb[from + 2 - c]!;
    }
  return out;
}

/** The model's output as vehicle boxes in input pixels, the surest first, without overlaps. */
export function decode(
  out: Float32Array,
  minScore: number,
  maxOverlap: number,
): Box[] {
  const found: { score: number; box: Box }[] = [];
  let i = 0;
  for (const stride of STRIDES) {
    const cells = INPUT_PX / stride;
    for (let gy = 0; gy < cells; gy++)
      for (let gx = 0; gx < cells; gx++, i += VALUES_PER_CELL) {
        const best = Math.max(
          ...VEHICLE_CLASSES.map((c) => out[i + FIRST_CLASS + c]!),
        );
        const score = out[i + 4]! * best;
        if (score < minScore) continue;
        const cx = (out[i]! + gx) * stride;
        const cy = (out[i + 1]! + gy) * stride;
        const w = Math.exp(out[i + 2]!) * stride;
        const h = Math.exp(out[i + 3]!) * stride;
        found.push({
          score,
          box: {
            x1: cx - w / 2,
            y1: cy - h / 2,
            x2: cx + w / 2,
            y2: cy + h / 2,
          },
        });
      }
  }
  const kept: Box[] = [];
  for (const { box } of found.sort((a, b) => b.score - a.score))
    if (kept.every((k) => overlap(k, box) <= maxOverlap)) kept.push(box);
  return kept;
}

/** Intersection over union. */
function overlap(a: Box, b: Box): number {
  const w = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const h = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  if (w <= 0 || h <= 0) return 0;
  const area = (r: Box) => (r.x2 - r.x1) * (r.y2 - r.y1);
  return (w * h) / (area(a) + area(b) - w * h);
}

/** The model's file, downloaded unless it's there already. */
async function loadModel(cfg: DetectorConfig): Promise<string> {
  const path = join(MODELS_DIR, `${cfg.sha256}.onnx`);
  const good = (b: Buffer) =>
    createHash("sha256").update(b).digest("hex") === cfg.sha256;
  const held = await readFile(path).catch(() => undefined);
  if (held && good(held)) return path;
  const res = await fetch(cfg.url, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`detector download: HTTP ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  if (!good(body)) throw new Error("detector download: wrong SHA-256");
  await mkdir(MODELS_DIR, { recursive: true });
  await writeFile(`${path}.part`, body);
  await rename(`${path}.part`, path);
  return path;
}
