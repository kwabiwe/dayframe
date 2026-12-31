import { useEffect, useMemo, useRef } from "react";
import { NativeEventEmitter, NativeModules, Platform } from "react-native";
import { blockColorsFor, paletteColorFor } from "@dayframe/shared";

/** `ownerKey`: the signed-in account the iPhone accepted the command for (see `WatchTimerState`). */
type WatchTimerCommand = { requestId: string; ownerKey?: string } & (
  | { action: "start"; startedAt?: string }
  | { action: "stop"; entryId: string; stoppedAt?: string }
);

export type WatchTimerState = {
  ownerKey: string;
  entryId: string | null;
  startedAt: string | null;
  /** The temporary ID the running block had on this iPhone before it synced. */
  aliasId?: string | null;
  /** Which temporary IDs synced blocks had has been read: no `aliasId` then means the block had none. */
  identityKnown?: boolean;
};

const watchBridge = Platform.OS === "ios" ? NativeModules.DayframeWatchBridge : undefined;

/** The Watch draws on a dark face, so it always takes the Midnight display colours. */
const WATCH_MODE = "dark" as const;
/** Today's strip on the Watch holds at most this many activity segments (as Today's "Where today went"). */
export const WATCH_SEGMENT_LIMIT = 4;
/** A segment with no activity colour (no activity, or the grouped Other) is drawn in the neutral grey. */
export const WATCH_NEUTRAL_FILL = "#9AA2B4";

export type WatchDisplayInput = {
  activeEntry: {
    id: string;
    categoryName?: string | null;
    categoryColor?: string | null;
    categoryId?: string | null;
    description: string | null;
  } | null;
  segments: readonly { name: string; color: string | null; seconds: number }[];
  totalSeconds: number;
  goalMinutes: number | null | undefined;
};

/**
 * What the Watch shows around the timer: the running activity's name and colours, the block's
 * description, and today's covered time. Presentation only: it never carries the timer revision, so
 * a change here can never invalidate a Start or Stop the Watch has already sent.
 */
export type WatchDisplay = {
  entryId: string | null;
  activityName: string | null;
  activityFill: string | null;
  activityText: string | null;
  title: string | null;
  todaySeconds: number;
  goalSeconds: number | null;
  segments: { fill: string; seconds: number }[];
};

export function buildWatchDisplay(input: WatchDisplayInput): WatchDisplay {
  const entry = input.activeEntry;
  const activityName = entry?.categoryName?.trim() ? entry.categoryName.trim() : null;
  const colors = entry && activityName
    ? blockColorsFor(entry.categoryColor ?? entry.categoryId ?? null, WATCH_MODE, activityName)
    : null;
  const title = entry?.description?.trim() ? entry.description.trim() : null;
  // Whole minutes, like Today's strip, so the Watch hears about the day at most once a minute.
  const segments = input.segments.slice(0, WATCH_SEGMENT_LIMIT).map((segment) => ({
    fill: segment.color ? paletteColorFor(segment.color, segment.name, WATCH_MODE) : WATCH_NEUTRAL_FILL,
    seconds: Math.floor(segment.seconds / 60) * 60,
  }));
  const goalMinutes = input.goalMinutes ?? 0;
  return {
    entryId: entry?.id ?? null,
    activityName,
    activityFill: colors?.fill ?? null,
    activityText: colors?.text ?? null,
    title,
    todaySeconds: Math.floor(input.totalSeconds / 60) * 60,
    goalSeconds: goalMinutes > 0 ? goalMinutes * 60 : null,
    segments,
  };
}

/**
 * When a Stop takes effect. Now, unless the Watch queued it while the iPhone was out of reach: then the
 * moment it was pressed, kept inside the block (never before its start, never in the future).
 */
export function watchStopTime(startedAt: string, requested: string | undefined, now: number): string {
  const at = requested ? Date.parse(requested) : Number.NaN;
  if (!Number.isFinite(at)) return new Date(now).toISOString();
  const start = Date.parse(startedAt);
  const floor = Number.isFinite(start) ? start : Number.NEGATIVE_INFINITY;
  return new Date(Math.min(now, Math.max(floor, at))).toISOString();
}

const WATCH_START_MAX_AGE_MS = 5 * 60_000;

/** When a Start takes effect: the moment it was pressed on the Watch, or now if that can't be believed. */
export function watchStartTime(requested: string | undefined, now: number): string {
  const at = requested ? Date.parse(requested) : Number.NaN;
  const believable = Number.isFinite(at) && at <= now && now - at <= WATCH_START_MAX_AGE_MS;
  return new Date(believable ? at : now).toISOString();
}

/**
 * `ownerKnown` is false while the app is still finding out who is signed in (a cold start, including a
 * background wake from the Watch). Nothing is published then: the iPhone keeps answering the Watch with
 * the state it saved last, instead of telling it nobody is signed in. A signed-out app publishes null.
 */
export function useWatchTimer(
  ownerKnown: boolean,
  ownerKey: string | null,
  entryId: string | null,
  startedAt: string | null,
  readCurrent: () => WatchTimerState | null,
  apply: (command: WatchTimerCommand) => Promise<WatchTimerState | null>,
  display: WatchDisplay | null = null,
  /** Bumps after every completed server bootstrap: publish again even when the timer reads the same. */
  loadGeneration = 0,
  /**
   * A timer push changed the Watch while this app was in the background: refresh so a Watch Start
   * or Stop acts on the server's timer, not the one this suspended app last saw.
   */
  refreshAfterPush: () => Promise<unknown> = async () => undefined
) {
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const readCurrentRef = useRef(readCurrent);
  readCurrentRef.current = readCurrent;
  const refreshRef = useRef(refreshAfterPush);
  refreshRef.current = refreshAfterPush;

  useEffect(() => {
    if (!watchBridge) return;
    const events = new NativeEventEmitter(watchBridge);
    const subscription = events.addListener("dayframeWatchTimerCommand", (command: WatchTimerCommand) => {
      void applyRef.current(command).then(
        (state) => watchBridge.completeTimerCommand(command.requestId, state),
        () => watchBridge.completeTimerCommand(command.requestId, null)
      );
    });
    const pushes = events.addListener("dayframeWatchServerTimer", ({ requestId }: { requestId: string }) => {
      void refreshRef.current()
        .catch(() => undefined)
        .finally(() => watchBridge.completeServerTimerRefresh?.(requestId));
    });
    return () => {
      subscription.remove();
      pushes.remove();
    };
  }, []);

  useEffect(() => {
    if (!ownerKnown) return;
    const current = readCurrentRef.current();
    watchBridge?.updateTimerSnapshot(current?.ownerKey ?? null, current?.entryId ?? null, current?.startedAt ?? null,
      current?.aliasId ?? null, current?.identityKnown ?? false);
  }, [ownerKnown, ownerKey, entryId, startedAt, loadGeneration]);

  // Once per signed-in account and process: a silent push then tells this iPhone about timer changes
  // made elsewhere, so the Watch hears about them while Dayframe is in the background.
  const registeredFor = useRef<string | null>(null);
  useEffect(() => {
    if (!ownerKnown || !ownerKey || registeredFor.current === ownerKey) return;
    // Only a definite answer settles it: the Watch link may still be starting, so try again on the
    // next load.
    void registerWatchSyncPush().then((result) => {
      if (result === "registered") registeredFor.current = ownerKey;
    }, () => undefined);
  }, [ownerKnown, ownerKey, loadGeneration]);

  // One bridge call per real change: the model is rebuilt on renders, its content only on the minute.
  // The owner is part of the key: an account change clears the Watch's display natively, so the next
  // account's display is always sent again, even when it happens to read the same.
  const displayKey = useMemo(() => (ownerKey && display ? JSON.stringify([ownerKey, display]) : null), [ownerKey, display]);
  useEffect(() => {
    if (!ownerKnown || !watchBridge?.updateTimerDisplay) return;
    watchBridge.updateTimerDisplay(displayKey ? (JSON.parse(displayKey) as [string, WatchDisplay])[1] : null);
  }, [ownerKnown, displayKey]);
}

/**
 * Once per signed-in account and process, gives the server this iPhone's push-to-start token. iOS can
 * issue it after the first load, so each later load tries again until it is registered.
 */
export function useLiveActivityStartPush(ownerKey: string | null, loadGeneration: number) {
  const registeredFor = useRef<string | null>(null);
  useEffect(() => {
    if (Platform.OS !== "ios" || !ownerKey || registeredFor.current === ownerKey) return;
    void registerLiveActivityStart().then((result) => {
      if (result === "registered") registeredFor.current = ownerKey;
    }, () => undefined);
  }, [ownerKey, loadGeneration]);
}

async function registerLiveActivityStart() {
  const [{ readActiveMobileAccount }, { registerLiveActivityStartDevice }] = await Promise.all([
    import("./mobileAccount"),
    import("./watchSyncDevice")
  ]);
  const owner = await readActiveMobileAccount();
  return owner ? registerLiveActivityStartDevice(owner) : "skipped";
}

/** Registers this iPhone's push token for timer pushes, only when a paired Watch has Dayframe. */
export async function registerWatchSyncPush() {
  if (!watchBridge?.watchAppInstalled || await watchBridge.watchAppInstalled() !== true) return "skipped";
  const [{ readActiveMobileAccount }, { registerWatchSyncDevice }] = await Promise.all([
    import("./mobileAccount"),
    import("./watchSyncDevice")
  ]);
  const owner = await readActiveMobileAccount();
  if (!owner) return "skipped";
  return registerWatchSyncDevice(owner);
}
