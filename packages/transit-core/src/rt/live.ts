// The live endpoints (apps/server/README.md#live-endpoints): GET /feeds/<id>/live, a feed's buses,
// service changes and AIS, and GET /networks/<id>/live/dispatch, a rail network's live dispatch. Each
// is one response for every visitor, so Cloudflare's edge can share it, with a section per live
// source. Shared by the server and the browser.
//
// Small data that changes often travels inline, in the compact formats history uses (vehicles as
// in /rt/history lines, AIS fixes as encodeFixes rows). Larger or rarely changing data is a pointer
// per service date to an immutable file (service changes, dispatch patches), fetched only when its
// version changes. Sections have a `kind` so readers pick the ones they understand.
//
// The body only changes when the data does (no request time or ages in it), so its ETag lets an
// unchanged poll be a 304.

import type { AisRow } from "../ais/fixes.ts";
import type { CompactSnapshot } from "./types.ts";

export const LIVE_SCHEMA = 1;

/** ok: current; stale: the latest data is older than its source's schedule allows; unavailable: none. */
export type LiveStatus = "ok" | "stale" | "unavailable";

interface DataSection {
  status: LiveStatus;
  /** Why data is stale or unavailable, for display. */
  error?: string;
}

/** The latest positions poll of a GTFS-RT feed (routes we draw only). */
export interface LiveVehiclesSection extends DataSection {
  kind: "vehicles";
  encoding: "rt-snapshot/1";
  data: CompactSnapshot | null;
}

/**
 * AIS fixes recorded in batches (packages/transit-core/DESIGN.md#seabus-ais) from `from` (exclusive) to `to`
 * (inclusive), by batch time. Everything recorded up to `to` is in these and the day files
 * (GET /feeds/<id>/days/<YYYYMMDD>/ais), so a reader whose day file reaches `from` has no gap.
 */
export interface LiveAisSection extends DataSection {
  kind: "ais";
  encoding: "ais-fixes/1";
  /** The route keys the fixes correct. */
  routes: string[];
  /** @deprecated Use `routes`; retained for clients built for single-route AIS feeds. */
  route?: string;
  from: number;
  to: number;
  data: AisRow[];
}

/** How busy a terminal is, by the car spaces those waiting take. */
export type TrafficLevel = "quiet" | "moderate" | "busy";

/** A terminal's traffic, estimated from its webcams' latest images. */
export interface TerminalTraffic {
  /** Undefined when no image is recent and clear enough to tell. */
  level?: TrafficLevel;
  /** Car spaces those waiting take (a semi, 3 or 4), over the cameras that count. */
  spaces?: number;
  /** Car spaces on a sailing, where known. */
  sailingHolds?: number;
  /** When the oldest image counted was taken (epoch ms). */
  at?: number;
  cameras: TerminalCamera[];
}

export interface TerminalCamera {
  id: string;
  name: string;
  /** The camera's own page. */
  page: string;
  /** The latest image, relative to the API base (immutable), and when it was taken (epoch ms). */
  image?: string;
  at?: number;
  /** Car spaces taken by those waiting in it. */
  spaces?: number;
}

/** Traffic at a feed's terminals (apps/server/README.md#terminal-webcams), by GTFS stop_id. */
export interface LiveTrafficSection extends DataSection {
  kind: "traffic";
  terminals: Record<string, TerminalTraffic>;
}

/** A version of a per-date file, and where to fetch it (relative to the API base; immutable). */
export interface VersionPointer {
  version: string;
  path: string;
}

/** The current version per service date (YYYYMMDD). */
interface PointerSection<K extends string> {
  kind: K;
  versions: Record<string, VersionPointer>;
}

/** Bus service changes (packages/transit-core/src/rt/changes.ts). */
export type LiveChangesSection = PointerSection<"changes">;
/** Live dispatch patches (packages/transit-core/DESIGN.md#dispatcher). */
export type LiveDispatchSection = PointerSection<"dispatch">;

export type LiveSection =
  | LiveVehiclesSection
  | LiveAisSection
  | LiveTrafficSection
  | LiveChangesSection
  | LiveDispatchSection;

export interface LiveResponse {
  schema: typeof LIVE_SCHEMA;
  /** Epoch ms when the server next expects new data (a poll or an AIS batch), or null if it doesn't know. */
  nextAt: number | null;
  /**
   * By source id. A feed's: "vehicles" and "changes" where it has real time, "ais" where its vessels
   * report AIS, "traffic" where its terminals have webcams. A rail network's: "dispatch".
   */
  sources: Record<string, LiveSection>;
}

/** The section with this id, if it's of this kind. */
export function sectionOf<K extends LiveSection["kind"]>(
  r: LiveResponse,
  id: string,
  kind: K,
): Extract<LiveSection, { kind: K }> | undefined {
  const s = r.sources[id];
  return s?.kind === kind ?
      (s as Extract<LiveSection, { kind: K }>)
    : undefined;
}
