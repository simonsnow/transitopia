import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import yazl from "yazl";
import {
  calendarRange,
  feedInfoFromCalendar,
  hasFeedInfo,
  writeWithFeedInfo,
} from "../src/gtfs-feed-info.ts";
import { feedForDate } from "@transitopia/transit-core/plan/types.ts";
import { serviceDate } from "@transitopia/transit-core/time.ts";
import { listEntries, readCsvAll, zipSignature } from "../src/gtfs-zip.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gtfs-feed-info-test-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function zip(name: string, files: Record<string, string>) {
  const z = new yazl.ZipFile();
  for (const [f, text] of Object.entries(files))
    z.addBuffer(Buffer.from(text), f);
  z.end();
  const path = join(dir, name);
  await pipeline(z.outputStream, createWriteStream(path));
  return path;
}

const header =
  "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n";
// As Calgary Transit's: no feed_info.txt, a calendar plus added dates.
const calgary = {
  "agency.txt":
    "agency_id,agency_name,agency_url,agency_timezone,agency_lang\nCT,Calgary Transit,https://www.calgarytransit.com,America/Edmonton,en\n",
  "routes.txt": "route_id,route_short_name\n93-20800,93\n",
  "calendar.txt": `${header}wk,1,1,1,1,1,0,0,20261013,20261218\nnone,0,0,0,0,0,0,0,20261001,20270101\n`,
  "calendar_dates.txt":
    "service_id,date,exception_type\nnone,20261219,1\nwk,20261111,2\nwk,20261005,2\n",
};

describe("feed_info.txt from the calendar", () => {
  it("takes the range from calendar ranges with a weekday and added dates", async () => {
    const path = await zip("range.zip", calgary);
    expect(await calendarRange(path)).toEqual({
      start: "20261013",
      end: "20261219",
    });
  });

  it("versions by start date and content, the same for the same files", async () => {
    const a = await feedInfoFromCalendar(await zip("a.zip", calgary));
    const b = await feedInfoFromCalendar(await zip("b.zip", calgary));
    const c = await feedInfoFromCalendar(
      await zip("c.zip", {
        ...calgary,
        "routes.txt": "route_id,route_short_name\n93-20801,93\n",
      }),
    );
    expect(a.feed_version).toMatch(/^20261013-[0-9a-f]{8}$/);
    expect(b.feed_version).toBe(a.feed_version);
    expect(c.feed_version).not.toBe(a.feed_version);
    expect(a.feed_publisher_name).toBe("Calgary Transit");
  });

  it("writes it into a copy of the zip, keeping every other file", async () => {
    const src = await zip("src.zip", calgary);
    const dest = join(dir, "dest.zip");
    const row = await feedInfoFromCalendar(src);
    await writeWithFeedInfo(src, dest, row);
    expect((await listEntries(dest)).sort()).toEqual(
      [...Object.keys(calgary), "feed_info.txt"].sort(),
    );
    expect(await readCsvAll(dest, "feed_info.txt")).toEqual([row]);
    expect(await readCsvAll(dest, "calendar.txt")).toEqual(
      await readCsvAll(src, "calendar.txt"),
    );
    // feed_info.txt is left out of the signature, so the timetable check still works.
    expect(await zipSignature(dest)).toBe(await zipSignature(src));
  });

  // As TransLink's from 2026-12-18: no feed_info.txt, this schedule period and the next in one zip.
  const translink = {
    "agency.txt": "agency_id,agency_name\nTL,TransLink\n",
    "routes.txt": "route_id,route_short_name\n6641,099\n",
    "calendar.txt": `${header}1_a,1,1,1,1,1,0,0,20260907,20270103\n1_b,1,1,1,1,1,0,0,20270104,20270418\n`,
    "signup_periods.txt":
      "sign_id,from_date,to_date\n221,20260907,20270103\n224,20270104,20270418\n",
  };

  it("versions by when it was published, so a later export is the newer one", async () => {
    const path = await zip("translink.zip", translink);
    const info = async (published: string) => {
      const row = await feedInfoFromCalendar(path, new Date(published));
      return {
        version: row.feed_version!,
        start: serviceDate(row.feed_start_date!),
        end: serviceDate(row.feed_end_date!),
        path: "",
        builtAt: "",
      };
    };
    const dec18 = await info("Fri, 18 Dec 2026 19:04:59 GMT");
    const dec24 = await info("Thu, 24 Dec 2026 16:37:14 GMT");
    expect(dec24).toMatchObject({
      version: "26SEP_20261224T163714Z",
      start: "20260907",
      end: "20270418",
    });
    // TransLink's last version with its own feed_info.txt, and one if it adds it back.
    const own = {
      ...dec18,
      version: "26SEP_20261211",
      end: serviceDate("20270103"),
    };
    const restored = { ...dec18, version: "26SEP_20270101" };
    const pick = (date: string, ...feeds: (typeof own)[]) =>
      feedForDate(
        { schema: 1, generatedAt: "", coverage: null, feeds },
        serviceDate(date),
      )?.version;
    for (const date of ["20260907", "20270103", "20270104", "20270418"])
      expect(pick(date, dec24, own, dec18)).toBe(dec24.version);
    expect(pick("20270104", restored, dec24)).toBe(restored.version);
  });

  it("knows a feed_info.txt it can use", async () => {
    const withInfo = (text: string) => ({
      ...translink,
      "feed_info.txt": text,
    });
    expect(await hasFeedInfo(await zip("none.zip", translink))).toBe(false);
    expect(
      await hasFeedInfo(
        await zip(
          "own.zip",
          withInfo(
            "feed_start_date,feed_end_date,feed_version\n20260907,20270103,26SEP_20261211\n",
          ),
        ),
      ),
    ).toBe(true);
    expect(
      await hasFeedInfo(
        await zip("partial.zip", withInfo("feed_version\n26SEP_20261211\n")),
      ),
    ).toBe(false);
  });

  it("refuses a feed without service dates", async () => {
    const path = await zip("empty.zip", { "agency.txt": "agency_id\nx\n" });
    await expect(feedInfoFromCalendar(path)).rejects.toThrow(/no service/);
  });
});
