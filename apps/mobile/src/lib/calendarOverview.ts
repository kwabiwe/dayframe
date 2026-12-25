import type { NativeCalendarPresentationEntry } from "./nativeCalendarPresentation";
import { formatLocalDateKey } from "./reportsRanges";

export function offsetDayKey(dayKey: string, days: number) {
  const [year, month, day] = dayKey.split("-").map(Number);
  return formatLocalDateKey(new Date(year, month - 1, day + days, 12));
}

export function calendarOverviewDayKeys(selectedDayKey: string, count: 3 | 7) {
  const [year, month, day] = selectedDayKey.split("-").map(Number);
  const date = new Date(year, month - 1, day, 12);
  const offset = count === 7 ? (date.getDay() + 6) % 7 : 1;
  return Array.from({ length: count }, (_, index) => (
    offsetDayKey(selectedDayKey, index - offset)
  ));
}

// Allow for an extra day at the edge of the three-day view and a zone boundary.
// Older servers omit the history size and still include a 60-day window.
export function calendarArchiveWeek(selectedDayKey: string, todayKey: string, historyDays = 60) {
  const [week] = calendarOverviewDayKeys(selectedDayKey, 7);
  return week && week < offsetDayKey(todayKey, 3 - historyDays) ? week : null;
}

function overviewBlockMinutes(
  entry: Pick<NativeCalendarPresentationEntry, "startedAtMs" | "stoppedAtMs">,
  day: { dayStartMs: number; dayEndMs: number },
  now: number,
) {
  const localMinute = (ms: number) => {
    const date = new Date(ms);
    return date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
  };
  const start = entry.startedAtMs <= day.dayStartMs ? 0 : localMinute(entry.startedAtMs);
  const end = entry.stoppedAtMs ?? now;
  return { start, end: end >= day.dayEndMs ? 1_440 : Math.max(start, localMinute(end)) };
}

export const CALENDAR_OVERVIEW_HOUR_HEIGHT = 54;

export function calendarOverviewBlockGeometry(
  entry: Pick<NativeCalendarPresentationEntry, "startedAtMs" | "stoppedAtMs">,
  day: { dayStartMs: number; dayEndMs: number },
  now: number,
  hairlineWidth: number,
) {
  const { start, end } = overviewBlockMinutes(entry, day, now);
  const durationHeight = (end - start) * CALENDAR_OVERVIEW_HOUR_HEIGHT / 60;
  const height = Math.max(hairlineWidth, durationHeight >= 20 ? durationHeight - 2 : durationHeight);
  const top = Math.min(start * CALENDAR_OVERVIEW_HOUR_HEIGHT / 60, 24 * CALENDAR_OVERVIEW_HOUR_HEIGHT - height);
  return { top, height };
}
