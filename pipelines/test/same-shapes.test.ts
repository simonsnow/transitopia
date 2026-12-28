import { describe, expect, it } from "vitest";
import type { LonLat } from "@transitopia/transit-core/geo.ts";
import { sameShapes } from "../build-schedule.ts";

describe("sameShapes", () => {
  const coords: LonLat[] = [
    [-123.1, 49.28],
    [-123.11, 49.27],
  ];
  const shape = (id: string, stops: string[], c = coords) => ({
    id,
    kind: "bus" as const,
    stops: new Set(stops),
    coords: c,
  });

  it("joins one line under two periods' ids, whatever order its stops are seen in", () => {
    expect(
      sameShapes([
        shape("sep", ["1", "2"]),
        shape("jan", ["2", "1"]),
        shape("jan2", ["1", "2"]),
      ]),
    ).toEqual(
      new Map([
        ["jan", "sep"],
        ["jan2", "sep"],
      ]),
    );
  });

  it("keeps lines apart that differ in path, direction, stops or kind", () => {
    expect(
      sameShapes([
        shape("a", ["1", "2"]),
        shape("moved", ["1", "2"], [coords[0]!, [-123.11, 49.271]]),
        shape("back", ["1", "2"], coords.toReversed()),
        shape("express", ["1"]),
        { ...shape("ferry", ["1", "2"]), kind: "shape" },
      ]).size,
    ).toBe(0);
  });
});
