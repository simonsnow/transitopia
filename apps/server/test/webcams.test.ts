import { afterEach, describe, expect, it, vi } from "vitest";
import inlandFeed from "@transitopia/config/feeds/bc-inland-ferries/feed.json" with { type: "json" };
import { parseFeed } from "@transitopia/transit-core/config.ts";
import { RtService } from "../src/rt/service.ts";
import { decode } from "../src/rt/vehicle-detector.ts";
import { inPolygon, Webcams, type Box } from "../src/rt/webcams.ts";

const feed = parseFeed(inlandFeed);
const cfg = feed.webcams!;
const NOW = Date.parse("2026-12-28T20:40:00Z");
const TAKEN = "2026-12-28T13:33:54-07:00";

/** A small box centred at a point of the image. */
const at = (x: number, y: number): Box => ({
  x1: x - 0.01,
  y1: y - 0.01,
  x2: x + 0.01,
  y2: y + 0.01,
});
/** In both terminals' lanes, and in neither. */
const QUEUED = at(0.65, 0.5);
const PARKED = at(0.3, 0.44);

/** DriveBC, with every camera's image taken at `taken()`; cameras in `off` are switched off. */
function driveBc(taken: () => string, off: number[] = []) {
  return vi.fn(async (u: string) => {
    const api = /\/api\/webcams\/(\d+)\/$/.exec(u);
    if (api)
      return Response.json({
        is_on: !off.includes(Number(api[1])),
        last_update_modified: taken(),
      });
    return new Response(`${u} ${taken()}`);
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

function webcams(found: Box[] | undefined, fetch: typeof globalThis.fetch) {
  return new Webcams({
    feed: feed.id,
    cfg,
    find: async () => found,
    log: () => {},
    fetch,
  });
}
const many = (n: number) => Array.from({ length: n }, () => QUEUED);

describe("terminal webcams", () => {
  it("counts only the vehicles in the lanes", async () => {
    const w = webcams(
      [QUEUED, QUEUED, PARKED],
      driveBc(() => TAKEN),
    );
    await w.poll();
    const s = w.section(NOW);
    expect(s.status).toBe("ok");
    expect(s.terminals["balfour"]).toMatchObject({
      level: "quiet",
      vehicles: 2,
      sailingHolds: 80,
      at: Date.parse(TAKEN),
    });
    const [lineup, ramp] = s.terminals["balfour"]!.cameras;
    expect(lineup!.page).toBe("https://www.drivebc.ca/cameras/303");
    // Shown, but not counted.
    expect(ramp!.image).toBeDefined();
    expect(ramp!.vehicles).toBeUndefined();
  });

  it("is busier with more vehicles", async () => {
    for (const [n, level] of [
      [14, "quiet"],
      [15, "moderate"],
      [35, "busy"],
    ] as const) {
      const w = webcams(
        many(n),
        driveBc(() => TAKEN),
      );
      await w.poll();
      expect(w.section(NOW).terminals["kootenay-bay"]!.level).toBe(level);
    }
  });

  it("claims nothing from an old or dark image, or a camera that's off", async () => {
    const old = webcams(
      [],
      driveBc(() => TAKEN),
    );
    await old.poll();
    const later = old.section(NOW + 3_600_000);
    expect(later.status).toBe("stale");
    expect(later.terminals["balfour"]!.level).toBeUndefined();
    expect(later.terminals["balfour"]!.vehicles).toBeUndefined();
    // The image and its time still show.
    expect(later.terminals["balfour"]!.cameras[0]!.at).toBe(Date.parse(TAKEN));

    const dark = webcams(
      undefined,
      driveBc(() => TAKEN),
    );
    await dark.poll();
    expect(dark.section(NOW).terminals["balfour"]!.level).toBeUndefined();

    const off = webcams(
      [],
      driveBc(() => TAKEN, [303]),
    );
    await off.poll();
    expect(off.section(NOW).terminals["balfour"]!.level).toBeUndefined();
    expect(off.section(NOW).terminals["kootenay-bay"]!.level).toBe("quiet");
  });

  it("downloads an image only when there's a new one", async () => {
    let taken = TAKEN;
    const fetch = driveBc(() => taken);
    const images = () =>
      fetch.mock.calls.filter(([u]) => String(u).endsWith(".jpg")).length;
    const w = webcams([], fetch);
    await w.poll();
    const once = images();
    await w.poll();
    expect(images()).toBe(once);
    taken = "2026-12-28T13:39:24-07:00";
    await w.poll();
    expect(images()).toBe(2 * once);
  });
});

describe("the feed's live endpoint", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("has the traffic, and serves the image it was counted in", async () => {
    vi.stubGlobal(
      "fetch",
      driveBc(() => new Date().toISOString()),
    );
    const service = new RtService({
      feeds: [feed],
      record: false,
      dispatch: false,
      aisApiKey: null,
      findVehicles: async () => many(3),
      log: () => {},
    });
    await service.start();
    const get = (path: string) => service.handle(path, new URLSearchParams());
    const terminal = async () => {
      const r = await get("/feeds/bc-inland-ferries/live");
      return JSON.parse(String(r.body)).sources.traffic.terminals.balfour;
    };
    await vi.waitFor(async () => expect((await terminal()).vehicles).toBe(3));
    const image = await get(`/${(await terminal()).cameras[0].image}`);
    expect(image.status).toBe(200);
    expect(image.headers["Content-Type"]).toBe("image/jpeg");
    expect(String(image.body)).toContain("/images/303.jpg");
    const none = await get("/feeds/bc-inland-ferries/webcams/nope/00.jpg");
    expect(none.status).toBe(404);
    await service.stop();
  });

  it("polls nothing without RT_POLL", async () => {
    const fetch = driveBc(() => TAKEN);
    vi.stubGlobal("fetch", fetch);
    const service = new RtService({
      feeds: [feed],
      poll: false,
      dispatch: false,
      findVehicles: async () => [],
      log: () => {},
    });
    await service.start();
    await service.stop();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("vehicle detector", () => {
  it("decodes the model's grid, vehicles only, one box each", () => {
    const VALUES = 85;
    const out = new Float32Array(8400 * VALUES);
    const put = (cell: number, cls: number, score: number) => {
      // Centred in its cell, 4 cells wide and high.
      out.set([0.5, 0.5, Math.log(4), Math.log(4), 1], cell * VALUES);
      out[cell * VALUES + 5 + cls] = score;
    };
    put(10, 2, 0.9); // a car
    put(11, 7, 0.5); // the same vehicle, also as a truck
    put(40, 0, 0.9); // a person
    put(60, 5, 0.1); // hardly a bus
    // At the first grid's 8 px cells.
    const round = (b: Box) =>
      Object.fromEntries(Object.entries(b).map(([k, v]) => [k, Math.round(v)]));
    expect(decode(out, 0.2, 0.4).map(round)).toEqual([
      { x1: 68, y1: -12, x2: 100, y2: 20 },
    ]);
  });

  it("tells inside a polygon from outside", () => {
    const triangle = [
      [0, 0],
      [1, 0],
      [0, 1],
    ] as const;
    expect(inPolygon(0.2, 0.2, triangle)).toBe(true);
    expect(inPolygon(0.8, 0.8, triangle)).toBe(false);
  });
});
