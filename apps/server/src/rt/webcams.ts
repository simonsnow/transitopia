// Traffic at a feed's terminals from their webcams (apps/server/README.md#terminal-webcams): the
// leader fetches each camera's latest image on a fixed schedule, works out the car spaces
// taken by the vehicles waiting in it (vehicle-detector.ts, car-spaces.ts), and serves the count with the very image it was counted in, so a rider can
// check it. Client requests never trigger a fetch.

import { createHash } from "node:crypto";
import type { FeedInfo } from "@transitopia/transit-core/config.ts";
import type {
  LiveTrafficSection,
  TerminalTraffic,
} from "@transitopia/transit-core/rt/live.ts";
import { serverConfig } from "../config.ts";
import { carSpaces } from "./car-spaces.ts";

export type WebcamsConfig = NonNullable<FeedInfo["webcams"]>;
type Terminal = WebcamsConfig["terminals"][number];
type Camera = Terminal["cameras"][number];

/** A box in an image: its corners, as shares of the image's width and height. */
export interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** The vehicles in an area of a JPEG, or undefined when it's too dark to tell. */
export type FindVehicles = (
  jpeg: Buffer,
  area: Box,
) => Promise<Box[] | undefined>;

interface Held {
  jpeg: Buffer;
  version: string;
  /** When it was taken (epoch ms). */
  at: number;
  /** Car spaces those waiting take, if it was counted. */
  spaces: number | undefined;
}

interface Provider {
  /** The camera's page, for people. */
  page: (camera: number) => string;
  /** Its latest image and when that was taken (epoch ms); throws when it has none to show. */
  latest: (
    camera: number,
    get: (url: string) => Promise<Response>,
  ) => Promise<{ url: string; at: number }>;
}

const DRIVEBC = "https://www.drivebc.ca";

const PROVIDERS: Record<WebcamsConfig["provider"], Provider> = {
  // British Columbia's highway cameras. The image itself doesn't say when it was taken.
  drivebc: {
    page: (camera) => `${DRIVEBC}/cameras/${camera}`,
    latest: async (camera, get) => {
      const info = (await (
        await get(`${DRIVEBC}/api/webcams/${camera}/`)
      ).json()) as { is_on?: boolean; last_update_modified?: string };
      if (!info.is_on) throw new Error("camera is off");
      const at = Date.parse(info.last_update_modified ?? "");
      if (Number.isNaN(at)) throw new Error("no time for its image");
      return { url: `${DRIVEBC}/images/${camera}.jpg`, at };
    },
  },
};

/** Images kept per camera: a page showing the one before can still load it. */
const IMAGES_KEPT = 3;

export class Webcams {
  private held = new Map<string, Held[]>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private work: Promise<void> | undefined;
  private running = false;
  private lastOkAt: number | undefined;
  private lastError: string | undefined;
  private readonly feed: string;
  private readonly cfg: WebcamsConfig;
  private readonly find: FindVehicles;
  private readonly log: (msg: string) => void;
  private readonly fetchImage: typeof fetch;

  constructor(opts: {
    feed: string;
    cfg: WebcamsConfig;
    find: FindVehicles;
    log?: (msg: string) => void;
    /** For tests. */
    fetch?: typeof fetch;
  }) {
    this.feed = opts.feed;
    this.cfg = opts.cfg;
    this.find = opts.find;
    this.log = opts.log ?? ((m) => console.log(`[webcams] ${m}`));
    this.fetchImage = opts.fetch ?? fetch;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const round = () => {
      this.work = this.poll().finally(() => {
        if (this.running) this.timer = setTimeout(round, this.cfg.pollS * 1000);
      });
    };
    round();
  }

  /** Resolves once the round under way has finished. */
  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    await this.work;
  }

  /** Every camera's latest image, one at a time (they're counted on the server's CPU). */
  async poll(): Promise<void> {
    for (const t of this.cfg.terminals)
      for (const c of t.cameras) {
        try {
          await this.pollCamera(c);
          this.lastOkAt = Date.now();
        } catch (e) {
          this.lastError = `${c.id}: ${(e as Error).message}`;
          this.log(this.lastError);
        }
      }
  }

  private async pollCamera(c: Camera): Promise<void> {
    const images = this.held.get(c.id) ?? [];
    const last = images[0];
    const latest = await PROVIDERS[this.cfg.provider].latest(c.camera, (url) =>
      this.get(url),
    );
    if (last?.at === latest.at) return;
    const jpeg = Buffer.from(await (await this.get(latest.url)).arrayBuffer());
    const version = createHash("sha1").update(jpeg).digest("hex").slice(0, 16);
    const boxes = c.queue && (await this.find(jpeg, boundsOf(c.queue)));
    const spaces =
      boxes
      && c.lanes
      && carSpaces(
        boxes.filter((b) =>
          inPolygon((b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2, c.queue!),
        ),
        c.lanes,
      ).reduce((n, w) => n + w.spaces, 0);
    this.held.set(
      c.id,
      [{ jpeg, version, at: latest.at, spaces }, ...images].slice(
        0,
        IMAGES_KEPT,
      ),
    );
  }

  private async get(url: string): Promise<Response> {
    const res = await this.fetchImage(url, {
      signal: AbortSignal.timeout(serverConfig.fetchTimeoutS * 1000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }

  image(camera: string, version: string): Buffer | undefined {
    return this.held.get(camera)?.find((h) => h.version === version)?.jpeg;
  }

  section(now: number): LiveTrafficSection {
    const terminals = Object.fromEntries(
      this.cfg.terminals.map((t) => [t.stop, this.terminal(t, now)]),
    );
    const known = Object.values(terminals).some((t) => t.level !== undefined);
    return {
      kind: "traffic",
      status:
        known ? "ok"
        : this.held.size ? "stale"
        : "unavailable",
      terminals,
    };
  }

  private terminal(t: Terminal, now: number): TerminalTraffic {
    const fresh = (at: number) => now - at <= this.cfg.staleS * 1000;
    const cameras = t.cameras.map((c) => {
      const h = this.held.get(c.id)?.[0];
      return {
        id: c.id,
        name: c.name,
        page: PROVIDERS[this.cfg.provider].page(c.camera),
        ...(h ?
          {
            image: `feeds/${this.feed}/webcams/${c.id}/${h.version}.jpg`,
            at: h.at,
            ...(h.spaces !== undefined && fresh(h.at) ?
              { spaces: Math.round(h.spaces) }
            : {}),
          }
        : {}),
      };
    });
    // Every camera that counts must have its say: a missing one would pass a full lot off as empty.
    const counting = t.cameras.flatMap((c, i) =>
      c.queue ? [cameras[i]!] : [],
    );
    if (!counting.length || counting.some((c) => c.spaces === undefined))
      return { cameras };
    const spaces = counting.reduce((n, c) => n + c.spaces!, 0);
    return {
      level:
        spaces >= t.busyFrom ? "busy"
        : spaces >= t.moderateFrom ? "moderate"
        : "quiet",
      spaces,
      ...(t.sailingHolds ? { sailingHolds: t.sailingHolds } : {}),
      at: Math.min(...counting.map((c) => c.at!)),
      cameras,
    };
  }

  status(now = Date.now()) {
    return {
      polling: this.running,
      lastOkAgeS:
        this.lastOkAt === undefined ?
          null
        : Math.round((now - this.lastOkAt) / 1000),
      lastError: this.lastError ?? null,
      cameras: Object.fromEntries(
        this.cfg.terminals.flatMap((t) =>
          t.cameras.map((c) => {
            const h = this.held.get(c.id)?.[0];
            return [
              c.id,
              h ?
                {
                  imageAgeS: Math.round((now - h.at) / 1000),
                  spaces: h.spaces === undefined ? null : Math.round(h.spaces),
                }
              : null,
            ];
          }),
        ),
      ),
    };
  }
}

function boundsOf(polygon: readonly (readonly [number, number])[]): Box {
  const xs = polygon.map((p) => p[0]);
  const ys = polygon.map((p) => p[1]);
  return {
    x1: Math.min(...xs),
    y1: Math.min(...ys),
    x2: Math.max(...xs),
    y2: Math.max(...ys),
  };
}

export function inPolygon(
  x: number,
  y: number,
  polygon: readonly (readonly [number, number])[],
): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]!;
    const [xj, yj] = polygon[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
      inside = !inside;
  }
  return inside;
}
