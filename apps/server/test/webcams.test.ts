import { afterEach, describe, expect, it, vi } from "vitest";
import inlandFeed from "@transitopia/config/feeds/bc-inland-ferries/feed.json" with { type: "json" };
import { parseFeed } from "@transitopia/transit-core/config.ts";
import { RtService } from "../src/rt/service.ts";
import { carSpaces } from "../src/rt/car-spaces.ts";
import { decode } from "../src/rt/vehicle-detector.ts";
import { inPolygon, Webcams, type Box } from "../src/rt/webcams.ts";

const feed = parseFeed(inlandFeed);
const cfg = feed.webcams!;
const NOW = Date.parse("2026-12-28T20:40:00Z");
const TAKEN = "2026-12-28T13:33:54-07:00";

/** A small box centred at a point of the image. */
const at = (x: number, y: number): Box => ({
  x1: x - 0.01,
  y1: y - 0.02,
  x2: x + 0.01,
  y2: y + 0.02,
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

function webcams(
  found: Box[] | undefined,
  fetch: typeof globalThis.fetch,
  config = cfg,
) {
  return new Webcams({
    feed: feed.id,
    cfg: config,
    find: async () => found,
    log: () => {},
    fetch,
  });
}
/** Cars side by side, in lanes of their own. */
const abreast = (n: number) =>
  [0.5, 0.58, 0.66].slice(0, n).map((x) => at(x, 0.5));

describe("terminal webcams", () => {
  it("counts only what is in the lanes", async () => {
    const w = webcams(
      [QUEUED, QUEUED, PARKED],
      driveBc(() => TAKEN),
    );
    await w.poll();
    const s = w.section(NOW);
    expect(s.status).toBe("ok");
    expect(s.terminals["balfour"]).toMatchObject({
      level: "quiet",
      spaces: 1,
      sailingHolds: 80,
      at: Date.parse(TAKEN),
    });
    const [lineup, ramp] = s.terminals["balfour"]!.cameras;
    expect(lineup!.page).toBe("https://www.drivebc.ca/cameras/303");
    // Shown, but not counted.
    expect(ramp!.image).toBeDefined();
    expect(ramp!.spaces).toBeUndefined();
  });

  it("is busier with a longer lineup", async () => {
    const short = {
      ...cfg,
      terminals: cfg.terminals.map((t) => ({
        ...t,
        moderateFrom: 2,
        busyFrom: 3,
      })),
    };
    for (const [n, level] of [
      [1, "quiet"],
      [2, "moderate"],
      [3, "busy"],
    ] as const) {
      const w = webcams(
        abreast(n),
        driveBc(() => TAKEN),
        short,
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
    expect(later.terminals["balfour"]!.spaces).toBeUndefined();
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
      findVehicles: async () => abreast(3),
      log: () => {},
    });
    await service.start();
    const get = (path: string) => service.handle(path, new URLSearchParams());
    const terminal = async () => {
      const r = await get("/feeds/bc-inland-ferries/live");
      return JSON.parse(String(r.body)).sources.traffic.terminals.balfour;
    };
    await vi.waitFor(async () => expect((await terminal()).spaces).toBe(3));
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

describe("car spaces", () => {
  const lanes = cfg.terminals[0]!.cameras[0]!.lanes!;
  const [meetX, meetY] = lanes.meetAt;
  /** The height in the image of the ground this many car spaces from the stop line. */
  const ground = (s: number) =>
    lanes.horizon + 1 / (lanes.spaceStep * (1 / lanes.spaceStep / 0.34 + s));
  /** A vehicle with its front there, in a lane (0: straight ahead; 1: one to the left). */
  const car = (s: number, lane = 1, rear = s, tall = 1.2): Box => {
    const x = (y: number) => meetX - lane * (y - meetY);
    const [y, w] = [ground(s), lanes.carWidth * (ground(s) - lanes.horizon)];
    const x1 = x(y) - w / 2;
    const x2 = x1 + 1.15 * w + (x(ground(rear)) - x(y));
    return { x1, x2, y1: y - tall * w, y2: y };
  };
  const total = (boxes: Box[]) =>
    carSpaces(boxes, lanes).reduce((n, v) => n + v.spaces, 0);

  it("counts a line of cars one each, near or far", () => {
    expect(total([0, 1, 2, 3, 4, 5, 6].map((s) => car(s)))).toBeCloseTo(7);
    // Two lanes at once, in any order.
    expect(total([car(1, 1), car(0, 2), car(0, 1), car(1, 2)])).toBeCloseTo(4);
  });

  it("counts a trailer by how far back the next vehicle is", () => {
    expect(total([car(0), car(3), car(4)])).toBeCloseTo(5);
    // Some slack isn't a trailer, and an empty lane isn't a vehicle.
    expect(total([car(0), car(1.4)])).toBeCloseTo(2);
    expect(total([car(0), car(9)])).toBeCloseTo(2);
  });

  it("counts a semi by its side, with nothing behind it", () => {
    const semi = total([car(0, 1, 2.5, 4)]);
    expect(semi).toBeGreaterThan(3);
    expect(semi).toBeLessThan(4);
  });

  it("counts a vehicle found twice once", () => {
    expect(carSpaces([car(0), car(0.2), car(1.1)], lanes)).toHaveLength(2);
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
