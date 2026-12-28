// How much room a lineup takes, in car spaces, from the vehicles found in a webcam image
// (apps/server/README.md#terminal-webcams). The detector finds trucks but not trailers, and doesn't
// say how long anything is, so lengths come from where things are: the lanes are flat ground seen in
// perspective, on which a car space covers a known step (feed.json → webcams, `lanes`).

import type { Box, WebcamsConfig } from "./webcams.ts";

export type Lanes = NonNullable<
  WebcamsConfig["terminals"][number]["cameras"][number]["lanes"]
>;

/** Two fronts in a lane closer than this (car spaces) are one vehicle, found twice. */
const SAME_VEHICLE = 0.35;
/** Fronts up to this far apart are a car and some slack; from there, something longer or hidden. */
const LONGER_THAN_A_CAR = 1.6;
/** The most a vehicle takes: a tractor and two trailers. Beyond it, the lane is just empty. */
const LONGEST = 5;
/** A box this much wider than a car's shows the side of something longer. */
const WIDER_THAN_A_CAR = 1.15;
/** ...unless it's this much wider than high: a car seen from its side, crossing or turning. */
const SIDE_ON = 1.6;
/** A vehicle's lane reaches this far to either side of its middle, in car widths. */
const LANE_REACH = 0.55;

export interface Waiting {
  box: Box;
  /** The car spaces it takes, with whatever is hidden behind it: 1 for a car. */
  spaces: number;
}

/** The vehicles waiting in lanes that face the camera, each once, with the car spaces they take. */
export function carSpaces(boxes: readonly Box[], lanes: Lanes): Waiting[] {
  const [meetX, meetY] = lanes.meetAt;
  /** How far from the camera the ground at this height in the image is, in car spaces. */
  const depth = (y: number) =>
    1 / Math.max(y - lanes.horizon, 1e-6) / lanes.spaceStep;
  const carWidth = (y: number) => lanes.carWidth * (y - lanes.horizon);
  /** The middle of its front: half a car from the edge farthest from where the lanes meet. */
  const middle = (b: Box) => {
    const half = Math.min(carWidth(b.y2), b.x2 - b.x1) / 2;
    return (b.x1 + b.x2) / 2 < meetX ? b.x1 + half : b.x2 - half;
  };
  // Nearest first: a box's bottom is the vehicle's front, on the ground.
  const left = boxes
    .filter((b) => b.y2 > lanes.horizon)
    .toSorted((a, b) => b.y2 - a.y2);
  const waiting: Waiting[] = [];
  for (let v = left.shift(); v; v = left.shift()) {
    const front = v;
    const at = depth(front.y2);
    // The next one behind in its lane, which runs from its front toward where the lanes meet.
    const behind = () =>
      left.findIndex((b) => {
        const along = (front.y2 - b.y2) / (front.y2 - meetY);
        const x = middle(front) + (meetX - middle(front)) * along;
        return (
          b.y2 > meetY && Math.abs(middle(b) - x) < LANE_REACH * carWidth(b.y2)
        );
      });
    let next = behind();
    while (next >= 0 && depth(left[next]!.y2) - at < SAME_VEHICLE) {
      left.splice(next, 1);
      next = behind();
    }
    const gap = next < 0 ? undefined : depth(left[next]!.y2) - at;
    let length = Math.min(sideLength(front), LONGEST);
    if (gap !== undefined) {
      length = Math.min(length, Math.max(1, gap));
      if (gap >= LONGER_THAN_A_CAR && gap <= LONGEST)
        length = Math.max(length, gap);
    }
    waiting.push({ box: front, spaces: length });
  }
  return waiting;

  /** A vehicle's length by how far its side reaches along its lane, past a car's width. */
  function sideLength(b: Box): number {
    const extra = b.x2 - b.x1 - WIDER_THAN_A_CAR * carWidth(b.y2);
    const across = Math.abs(meetX - middle(b));
    // Farther than where the lanes bend, a box says nothing about length.
    if (extra <= 0 || across === 0 || b.y2 <= meetY) return 1;
    if (b.x2 - b.x1 > SIDE_ON * lanes.aspect * (b.y2 - b.y1)) return 1;
    const rear = b.y2 - (extra * (b.y2 - meetY)) / across;
    return 1 + Math.min(LONGEST, depth(Math.max(rear, meetY)) - depth(b.y2));
  }
}
