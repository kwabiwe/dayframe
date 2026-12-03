import { useEffect, useMemo, useRef, type ComponentProps, type ReactNode } from "react";
import { Animated, StyleSheet, useWindowDimensions, View } from "react-native";
import Reanimated from "react-native-reanimated";
import { recordMobileLayout, type MobileAccessibilityDiagnostic } from "./diagnostics";
import type { MobileTheme } from "../../lib/mobileTheme";
import { MOBILE_TEXT_CAP } from "../../lib/mobileTypography";
import type { LandingRequest } from "../../lib/blocksMotion";
import { localLayoutTransition, localPresenceEntering, localPresenceExiting } from "../../lib/motion";
import type { QuickStartColumn } from "../../lib/quickStartMosaic";
import { QuickStartMosaic } from "../today/QuickStartMosaic";
import { TodayIdleCard } from "../today/TodayIdleCard";
import { TodayLiveBlock, type TodayLiveBlockPresentation } from "../today/TodayLiveBlock";
import { TODAY_OPEN_TRIP_LINE_HEIGHT, TodayOpenTripLine } from "../today/TodayOpenTripLine";
import type { ClockFormat } from "@dayframe/shared";
import type { MobileOpenTrip } from "../../lib/api";

export type TodayActiveTimerPresentation = TodayLiveBlockPresentation;

/**
 * Today's Blocks timer area: the live block (or the idle card) and the quick-start mosaic below it.
 * Each moving property has one owner (LayoutAnimation does nothing in this app; see
 * .codex/reference/motion.md): Reanimated moves the card slot, the mosaic and the landing; React
 * Native's native driver runs the live block's breathing ring and rolling digits. The card slot and
 * the mosaic animate their own layout changes, and
 * idle and live cards crossfade at the same geometry. With Reduce Motion the cards swap in place and
 * the live block's content fade is the single opacity change. The "Travelling since…" line (location
 * v4 step 5) fades inside its own reserved area below the card. Trip updates cannot move the mosaic.
 */
export function TodayTimerSurface({
  active,
  activeTimerActionsStyle,
  activeTimerDetailsStyle,
  clockFormat = "24h",
  diagnostic,
  liveHidden = false,
  liveLanding,
  motionPaused = false,
  onAddTime,
  onOpenActiveTimer,
  onStartActivity,
  onStartBlank,
  onStop,
  onSwitch,
  openTrip = null,
  quickStartColumns,
  reduceMotion,
  runningActivityId,
  theme,
  timeline,
  checks,
  blocks,
  wide = false,
}: {
  /** How the "Travelling since…" time reads (the Dashboard passes the user's setting). */
  clockFormat?: ClockFormat;
  /** The journey in progress, already checked for freshness; null hides the line. */
  openTrip?: MobileOpenTrip | null;
  active: TodayActiveTimerPresentation | null;
  activeTimerActionsStyle?: ComponentProps<typeof Animated.View>["style"];
  activeTimerDetailsStyle?: ComponentProps<typeof Animated.View>["style"];
  diagnostic?: MobileAccessibilityDiagnostic;
  /** The Stop flight's ghost has taken the live block's place: it is hidden at once, not faded. */
  liveHidden?: boolean;
  liveLanding: LandingRequest | null;
  /**
   * Today is covered (another tab or a pushed screen): the live block's looping motion holds still,
   * and uncovering it settles the quick-start tiles at rest.
   */
  motionPaused?: boolean;
  onAddTime: () => void;
  onOpenActiveTimer: () => void;
  onStartActivity: (activityId: string) => void;
  onStartBlank: () => void;
  onStop: () => void;
  onSwitch: () => void;
  quickStartColumns: QuickStartColumn[];
  reduceMotion: boolean;
  runningActivityId: string | null;
  theme: MobileTheme;
  timeline?: ReactNode;
  checks?: ReactNode;
  blocks?: ReactNode;
  wide?: boolean;
}) {
  // No card entrance on first paint, hydration or a cached launch.
  const painted = useRef(false);
  useEffect(() => {
    painted.current = true;
  }, []);
  // Builders are memoised so the 1 s timer tick does not re-register layout configs.
  const layout = useMemo(() => localLayoutTransition(reduceMotion), [reduceMotion]);
  const cardEntering = useMemo(() => localPresenceEntering(false), []);
  const cardExiting = useMemo(() => (reduceMotion ? undefined : localPresenceExiting(false)), [reduceMotion]);

  const { fontScale } = useWindowDimensions();
  // Allow the full status to wrap once at the same capped size as its text.
  const tripHeight = Math.ceil(2 * TODAY_OPEN_TRIP_LINE_HEIGHT * Math.min(fontScale, MOBILE_TEXT_CAP.metadata));

  const trip = (
    <View style={[styles.openTripReserve, wide && styles.wideTripReserve, { height: tripHeight }]} testID="today-open-trip-reserve">
      {openTrip ? (
        <Reanimated.View
          entering={painted.current && !reduceMotion ? cardEntering : undefined}
          exiting={cardExiting}
          testID="today-open-trip-slot"
        >
          <TodayOpenTripLine clockFormat={clockFormat} openTrip={openTrip} theme={theme} />
        </Reanimated.View>
      ) : null}
    </View>
  );

  return (
    <View style={wide && styles.grid} testID={wide ? "today-split" : undefined}>
      <View style={wide && styles.pair}>
        <Reanimated.View
          layout={layout}
          style={wide && styles.column}
          onLayout={(event) => recordMobileLayout(diagnostic, active ? "today.timer.running" : "today.timer.idle", event)}
          testID="today-timer-slot"
        >
          <Reanimated.View
            entering={painted.current && !reduceMotion ? cardEntering : undefined}
            exiting={cardExiting}
            style={wide && styles.fill}
            key={active ? "live" : "idle"}
            testID={active ? "today-live-slot" : "today-idle-slot"}
          >
            {active ? (
              <View
                pointerEvents={liveHidden ? "none" : "auto"}
                style={[wide && styles.fill, liveHidden ? styles.hidden : null]}
                testID="today-live-visibility"
              >
                <TodayLiveBlock
                  active={active}
                  actionsStyle={activeTimerActionsStyle}
                  detailsStyle={activeTimerDetailsStyle}
                  diagnostic={diagnostic}
                  landing={liveLanding}
                  motionPaused={motionPaused}
                  onAddTime={onAddTime}
                  onOpen={onOpenActiveTimer}
                  onStop={onStop}
                  onSwitch={onSwitch}
                  reduceMotion={reduceMotion}
                  stretch={wide}
                  theme={theme}
                />
              </View>
            ) : (
              <TodayIdleCard diagnostic={diagnostic} onAddTime={onAddTime} onStartBlank={onStartBlank} stretch={wide} theme={theme} />
            )}
          </Reanimated.View>
          {wide ? null : trip}
        </Reanimated.View>
        {wide ? <Reanimated.View layout={layout} style={styles.column}>{timeline}</Reanimated.View> : null}
      </View>
      {wide ? trip : null}
      <View style={wide && styles.pair}>
        <Reanimated.View layout={layout} style={wide && styles.column} testID="today-quick-start-slot">
          <QuickStartMosaic
            columns={quickStartColumns}
            dense={wide}
            focused={!motionPaused}
            onOpenRunning={onOpenActiveTimer}
            onStartActivity={onStartActivity}
            reduceMotion={reduceMotion}
            runningActivityId={active?.hasLiveActiveTimer ? runningActivityId : null}
            theme={theme}
            timerRunning={Boolean(active?.hasLiveActiveTimer)}
          />
        </Reanimated.View>
        {wide ? <Reanimated.View layout={layout} style={styles.column}>{blocks}</Reanimated.View> : null}
      </View>
      {wide ? null : <Reanimated.View layout={layout} style={styles.compactTimeline}>{timeline}</Reanimated.View>}
      <Reanimated.View layout={layout}>{checks}</Reanimated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { gap: 16 },
  pair: { flexDirection: "row", alignItems: "stretch", gap: 16 },
  column: { flexBasis: 0, flexGrow: 1, minWidth: 0 },
  fill: { flexGrow: 1 },
  compactTimeline: { marginTop: 14, marginBottom: 14 },
  wideTripReserve: { marginTop: -16, marginBottom: -16 },
  hidden: { opacity: 0 },
  openTripReserve: { justifyContent: "center", marginTop: 4 },
});
