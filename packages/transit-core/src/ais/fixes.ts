// AIS fixes: parsing Open Waters events, the compact wire format of the day files and the live
// endpoint, and which fixes belong to a service date. Shared by the RT service and the browser (packages/transit-core/DESIGN.md#seabus-ais).

import type { RtVehicle } from "../rt/types.ts";
import { serviceDayStart, type ServiceDate } from "../time.ts";
import type { AisFix } from "./match.ts";

const KN = 1852 / 3600;
/** AIS "not available" values. */
const SOG_NA = 102.3;
const COG_NA = 360;

/**
 * A fix from an Open Waters position report event (https://openwaters.io/api/ais/) for one of
 * `vessels` (MMSI → name), else undefined. `time` is when it was transmitted or received.
 */
export function parseAisMessage(
  msg: unknown,
  vessels: ReadonlyMap<string, string>,
): AisFix | undefined {
  const m = msg as {
    type?: string;
    msg_type?: string;
    mmsi?: number;
    time?: string;
    lat?: number;
    lon?: number;
    message?: { Sog?: number; Cog?: number; Valid?: boolean };
  };
  if (m.type !== "event" || m.msg_type !== "PositionReport") return undefined;
  const mmsi = String(m.mmsi ?? "").padStart(9, "0");
  const name = vessels.get(mmsi);
  if (name === undefined || m.message?.Valid === false) return undefined;
  const { lat, lon } = m;
  if (
    typeof lat !== "number"
    || typeof lon !== "number"
    || Math.abs(lat) > 90
    || Math.abs(lon) > 180
  )
    return undefined;
  const ts = Date.parse(m.time ?? "");
  if (!Number.isFinite(ts)) return undefined;
  const fix: AisFix = { mmsi, ts, lat, lon, name };
  const { Sog: sog, Cog: cog } = m.message ?? {};
  if (typeof sog === "number" && sog < SOG_NA) fix.sog = sog;
  if (typeof cog === "number" && cog < COG_NA) fix.cog = cog;
  return fix;
}

/** Fixes that can belong to a service date's trips: 03:00 that day to 03:00 the next (local, in `tz`). */
export function serviceDateWindow(
  serviceDate: ServiceDate,
  tz: string,
): [number, number] {
  const start = serviceDayStart(serviceDate, tz);
  return [start + 3 * 3_600_000, start + 27 * 3_600_000];
}

/** Recorded as RT vehicles (one snapshot per batch), so the RT recorder and its files can be reused. */
export function fixToVehicle(f: AisFix, routeKey: string): RtVehicle {
  const v: RtVehicle = {
    id: f.mmsi,
    routeKey,
    lat: f.lat,
    lon: f.lon,
    ts: f.ts,
  };
  if (f.name) v.label = f.name;
  if (f.cog !== undefined) v.bearing = f.cog;
  if (f.sog !== undefined) v.speed = Math.round(f.sog * KN * 100) / 100;
  return v;
}

export function vehicleToFix(v: RtVehicle): AisFix {
  const f: AisFix = { mmsi: v.id, ts: v.ts, lat: v.lat, lon: v.lon };
  if (v.label) f.name = v.label;
  if (v.bearing !== undefined) f.cog = v.bearing;
  if (v.speed !== undefined) f.sog = Math.round((v.speed / KN) * 10) / 10;
  return f;
}

/**
 * Response of GET /feeds/<id>/days/<YYYYMMDD>/ais: the fixes recorded for a service date so
 * far. Shared by every visitor (cached at the edge); the live endpoint's AIS section continues it.
 */
export interface AisDayResponse {
  status: "ok" | "stale" | "unavailable";
  error?: string;
  /** Epoch ms: every batch recorded up to this is included. */
  to: number;
  /** The date's window is over and every fix in it is included: this won't change. */
  complete: boolean;
  /** Sorted by ts. */
  fixes: AisRow[];
}

/** A fix in the compact wire format: [mmsi, name, ts, lat, lon, sog, cog]. */
export type AisRow = [
  string,
  string | null,
  number,
  number,
  number,
  number | null,
  number | null,
];

export function encodeFixes(fixes: AisFix[]): AisRow[] {
  return fixes.map((f) => [
    f.mmsi,
    f.name ?? null,
    f.ts,
    Math.round(f.lat * 1e5) / 1e5,
    Math.round(f.lon * 1e5) / 1e5,
    f.sog ?? null,
    f.cog ?? null,
  ]);
}

export function decodeFixes(rows: AisRow[]): AisFix[] {
  return rows.map(([mmsi, name, ts, lat, lon, sog, cog]) => {
    const f: AisFix = { mmsi, ts, lat, lon };
    if (name !== null) f.name = name;
    if (sog !== null) f.sog = sog;
    if (cog !== null) f.cog = cog;
    return f;
  });
}
