import { dominantMotionActivity } from "@dayframe/shared";
import type { DayframeMotionActivityRecord } from "../../../modules/dayframe-motion-activity";

const MINUTE_MS = 60_000;
export const MAX_SAVED_PLACE_TRIP_MS = 90 * MINUTE_MS;
/** A pause of 3 minutes or more is a stop (PRD D19), and a trip with a stop never logs itself. */
const MAX_SAVED_PLACE_TRIP_STOP_MS = 3 * MINUTE_MS;
export const MAX_PENDING_TRIPS_PER_PASS = 3;
const MAX_MOTION_RECORDS = 200;

type TravelMode = "automotive" | "cycling" | "walking" | "running";

/** Use the history locally. Only the dominant mode crosses the sync boundary. */
export function savedPlaceTripMode(
  records: readonly DayframeMotionActivityRecord[],
  startedAt: number,
  stoppedAt: number
): TravelMode | null {
  const duration = stoppedAt - startedAt;
  if (duration < MINUTE_MS || duration > MAX_SAVED_PLACE_TRIP_MS || records.length >= MAX_MOTION_RECORDS) return null;
  const ordered = records.filter(({startMs}) => Number.isFinite(startMs) && startMs < stoppedAt)
    .sort((left, right) => left.startMs - right.startMs);
  const travel = new Map<TravelMode, number>();
  let lastMovingEnd = startedAt;
  let moving = 0;
  for (const [index, record] of ordered.entries()) {
    const activity = dominantMotionActivity(record);
    if (record.confidence === "low" || activity === "stationary" || activity === "unknown") continue;
    const start = Math.max(startedAt, record.startMs);
    const end = ordered[index + 1]?.startMs ?? stoppedAt;
    if (end <= start) continue;
    if (start - lastMovingEnd >= MAX_SAVED_PLACE_TRIP_STOP_MS) return null;
    travel.set(activity, (travel.get(activity) ?? 0) + end - start);
    moving += end - start;
    lastMovingEnd = end;
  }
  if (stoppedAt - lastMovingEnd >= MAX_SAVED_PLACE_TRIP_STOP_MS || moving < duration * 0.7) return null;
  return [...travel].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null;
}

export async function readSavedPlaceTripMode(startedAt: number, stoppedAt: number) {
  const motion = await import("../../../modules/dayframe-motion-activity");
  if (motion.getAuthorizationStatus() !== "authorized") return null;
  const records = await motion.queryActivities(startedAt - 2 * MINUTE_MS, stoppedAt, MAX_MOTION_RECORDS);
  return savedPlaceTripMode(records, startedAt, stoppedAt);
}
