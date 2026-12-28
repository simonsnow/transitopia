import React from "react";
import type {
  TerminalTraffic,
  TrafficLevel,
} from "@transitopia/transit-core/rt/live.ts";
import { TRAFFIC_COLORS } from "@transitopia/transit-map/layers/static.ts";
import { CardSection } from "../components/InfoCard.tsx";
import { transitApi } from "../config.ts";
import { cardMinutes, type CardClock } from "./format.ts";

const LEVELS: Record<TrafficLevel, string> = {
  quiet: "Quiet",
  moderate: "Moderate",
  busy: "Busy",
};

/**
 * A ferry terminal's traffic (apps/web/README.md#terminal-traffic): how busy it is, from the car
 * spaces taken in its webcams' latest images, with those images and links to the webcams to check it by.
 */
export const TerminalTrafficSection: React.FC<{
  traffic: TerminalTraffic;
  clock: CardClock;
}> = ({ traffic, clock }) => {
  const { level, spaces, sailingHolds, at, cameras } = traffic;
  const [chosen, setChosen] = React.useState<string>();
  const camera = cameras.find((c) => c.id === chosen) ?? cameras[0];
  return (
    <CardSection title="Terminal traffic">
      <div className="flex items-center gap-2.5 py-2">
        <span
          aria-hidden="true"
          className="h-3.5 w-3.5 flex-none rounded-full border border-(--card-border)"
          style={level ? { background: TRAFFIC_COLORS[level] } : undefined}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-[14.5px] leading-snug font-bold">
            {level ? LEVELS[level] : "Can't tell right now"}
          </span>
          <span className="text-[12.5px] leading-snug text-(--card-muted)">
            {spaces === undefined || at === undefined ?
              "The webcam images are too old, too dark or missing."
            : `${spaces ? `The lineup takes about ${spaces} car ${spaces === 1 ? "space" : "spaces"}` : "No lineup seen"} at ${cardMinutes(at, clock)}${sailingHolds ? `; the ferry has about ${sailingHolds}` : ""}`
            }
          </span>
        </span>
      </div>
      {camera ?
        <div className="py-2">
          {cameras.length > 1 ?
            <div className="mb-2 flex flex-wrap gap-1.5">
              {cameras.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  aria-pressed={c === camera}
                  onClick={() => setChosen(c.id)}
                  className={`min-h-8 rounded-full border border-(--card-border) px-2.5 text-[12.5px] font-semibold hover:bg-(--card-hover) ${c === camera ? "bg-(--card-combined-bg)" : ""}`}>
                  {c.name}
                </button>
              ))}
            </div>
          : null}
          {camera.image && transitApi ?
            <img
              src={`${transitApi}${camera.image}`}
              alt={`Webcam: ${camera.name}`}
              className="block w-full rounded-lg"
            />
          : <p className="text-sm text-(--card-muted)">No image yet.</p>}
          <p className="mt-1.5 flex flex-wrap justify-between gap-x-3 text-[12.5px] text-(--card-muted)">
            {camera.at === undefined ? null : (
              <span>Taken at {cardMinutes(camera.at, clock)}</span>
            )}
            <a
              href={camera.page}
              target="_blank"
              rel="noreferrer"
              className="font-bold text-(--card-link)">
              Open webcam on DriveBC
            </a>
          </p>
        </div>
      : null}
    </CardSection>
  );
};
