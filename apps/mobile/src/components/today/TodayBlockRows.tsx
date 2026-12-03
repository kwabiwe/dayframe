import { DIVIDER_INSET_PAST_BLOCK, InsetDivider } from "../InsetDivider";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Reanimated, {
  Easing,
  ReduceMotion,
  type SharedValue,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { blockColorsFor, DAYFRAME_APP_ICONS, DAYFRAME_BLOCKS } from "@dayframe/shared";
import type { MobileTimeEntry } from "../../lib/api";
import { BLOCKS_SPRING, POP_REQUEST_TTL_MS, type LandingRequest } from "../../lib/blocksMotion";
import { QUICK_START_MOSAIC } from "../../lib/quickStartMosaic";
import { rowFlightNode } from "../../lib/stopFlight";
import { playHaptic } from "../../lib/haptics";
import type { HistoryEntryGroup } from "../../lib/historyPresentation";
import { localLayoutTransition, localPresenceEntering, localPresenceExiting } from "../../lib/motion";
import type { MobileTheme } from "../../lib/mobileTheme";
import { mobileTextProps } from "../../lib/mobileTypography";
import {
  canDeleteGroup,
  canStartAgain,
  ROW_BLOCK,
  ROW_SWIPE_COMMIT,
  rowBlockHeight,
  rowDuration,
  rowMeta,
  rowSpokenLabel,
  rowTimeRange,
  rowTitle,
  todayBlocksCaption,
} from "../../lib/todayBlockRows";
import { DayframeIcon } from "../icons/DayframeIcon";
import { recordMobileLayout, recordMobileTextLayout, type MobileAccessibilityDiagnostic } from "../accessibility/diagnostics";
import { ActivityBlockMark } from "./ActivityBlockMark";
import { spokenDuration } from "./todayBlocksLayout";
import { useClockFormat } from "../../lib/clockFormat";

type Entry = MobileTimeEntry;

/** How long a deleted row waits off-screen before springing back if the list still holds it. */
const DELETE_SETTLE_MS = 900;
/** A running row resists a little and never commits, as in the prototype. */
const LIVE_RESISTANCE = { limit: 40, factor: 0.4 } as const;

/**
 * "Today's blocks" (Blocks prototype): today's entries as rows whose activity block is as tall as
 * their time. Swipe right past the threshold to start the block again, left to delete it (with the
 * Dashboard's Undo); tap to edit, or to open a group of repeats. One Pan gesture per row owns the
 * swipe on the UI thread; vertical scrolling wins until the finger has moved 8 points sideways.
 */
export function TodayBlockRows({
  activeTimerRunning,
  activityIconFor,
  diagnostic,
  groups,
  nowMs,
  onDeleteEntries,
  onOpenEntry,
  onReplayEntry,
  reduceMotion,
  rowLanding,
  rowPop = null,
  theme,
  wide = false,
}: {
  activeTimerRunning: boolean;
  activityIconFor: (categoryId: string | null | undefined) => string | null;
  /** The accessibility probe's layout recorder (scripts/mobile-accessibility-qa-entry.tsx). */
  diagnostic?: MobileAccessibilityDiagnostic;
  groups: readonly HistoryEntryGroup[];
  nowMs: number;
  onDeleteEntries: (entries: Entry[]) => void;
  onOpenEntry: (entry: Entry) => void;
  onReplayEntry: (entry: Entry) => void;
  reduceMotion: boolean;
  rowLanding: LandingRequest | null;
  /** The Stop flight's arrival: that row's block pops and the row briefly highlights. */
  rowPop?: LandingRequest | null;
  theme: MobileTheme;
  wide?: boolean;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const clockFormat = useClockFormat();
  const layout = useMemo(() => localLayoutTransition(reduceMotion), [reduceMotion]);
  const entering = useMemo(() => localPresenceEntering(reduceMotion), [reduceMotion]);
  const exiting = useMemo(() => localPresenceExiting(reduceMotion), [reduceMotion]);
  // An opened group that no longer holds repeats (a child deleted) is forgotten, so a group that
  // forms again later starts closed.
  useEffect(() => {
    const grouped = new Set(groups.filter((group) => group.entries.length > 1).map((group) => group.key));
    setExpanded((current) => {
      const kept = [...current].filter((key) => grouped.has(key));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [groups]);
  const toggle = useCallback((key: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const rows = groups.length === 0 ? (
    <Reanimated.View entering={entering} layout={layout} style={styles.empty}>
      <Text {...mobileTextProps("itemTitle")} style={[styles.title, { color: theme.textPrimary }]}>No blocks yet</Text>
      <Text {...mobileTextProps("metadata")} style={[styles.meta, { color: theme.textSecondary }]}>Start one above</Text>
    </Reanimated.View>
  ) : groups.map((group, index) => {
    const grouped = group.entries.length > 1;
    const isExpanded = grouped && expanded.has(group.key);
    // A named A → B → A (location v3 PR 14): its name, a strip of its parts, never started again.
    const named = Boolean(group.name);
    return (
      <Reanimated.View entering={entering} exiting={exiting} key={group.key} layout={layout}>
        <TodayBlockRow
          activeTimerRunning={activeTimerRunning}
          blockSeconds={group.totalSeconds}
          count={grouped ? group.entries.length : 0}
          deletable={canDeleteGroup(group)}
          diagnostic={diagnostic}
          divider={index > 0}
          durationSeconds={group.totalSeconds}
          entry={group.representative.entry}
          expanded={grouped ? isExpanded : undefined}
          icon={activityIconFor(group.representative.entry.categoryId)}
          meta={rowMeta(group, nowMs, clockFormat)}
          parts={named ? [...group.entries].reverse().map(({ entry, overlapSeconds }) => ({ entry, seconds: overlapSeconds })) : undefined}
          startAgain={!named}
          title={named ? group.name : undefined}
          // The Expand/Collapse prefix already says how many entries the group holds.
          spokenLabel={rowSpokenLabel(group, nowMs, clockFormat, { omitCount: grouped })}
          onDelete={() => onDeleteEntries(group.entries.map(({ entry }) => entry))}
          onOpen={() => (grouped ? toggle(group.key) : onOpenEntry(group.representative.entry))}
          onReplay={() => onReplayEntry(group.representative.entry)}
          reduceMotion={reduceMotion}
          rowLanding={rowLanding}
          rowPop={rowPop}
          theme={theme}
        />
        {isExpanded ? (
          <Reanimated.View entering={entering} exiting={exiting} layout={layout} testID={`today-block-children-${group.key}`}>
            {group.entries.map(({ entry, overlapSeconds }) => (
              <Reanimated.View entering={entering} exiting={exiting} key={entry.id} layout={layout}>
                <TodayBlockRow
                  activeTimerRunning={activeTimerRunning}
                  blockSeconds={overlapSeconds}
                  child
                  count={0}
                  deletable={Boolean(entry.stoppedAt)}
                  divider
                  durationSeconds={overlapSeconds}
                  entry={entry}
                  icon={activityIconFor(entry.categoryId)}
                  meta={rowTimeRange(entry, nowMs, clockFormat)}
                  spokenLabel={rowSpokenLabel({ entries: [{ entry, overlapSeconds }], key: entry.id, representative: { entry, overlapSeconds }, totalSeconds: overlapSeconds }, nowMs, clockFormat)}
                  onDelete={() => onDeleteEntries([entry])}
                  onOpen={() => onOpenEntry(entry)}
                  onReplay={() => onReplayEntry(entry)}
                  reduceMotion={reduceMotion}
                  rowLanding={rowLanding}
                  rowPop={rowPop}
                  theme={theme}
                />
              </Reanimated.View>
            ))}
          </Reanimated.View>
        ) : null}
      </Reanimated.View>
    );
  });
  return (
    <View style={styles.section} testID="today-blocks">
      <View style={styles.head}>
        <Text {...mobileTextProps("sectionHeading")} accessibilityRole="header" style={[styles.heading, wide && styles.wideHeading, { color: theme.textPrimary }]}>
          Today's blocks
        </Text>
        {groups.length ? (
          <Text {...mobileTextProps("metadata")} style={[styles.caption, { color: theme.textMuted }]}>
            {todayBlocksCaption(groups)}
          </Text>
        ) : null}
      </View>
      <Reanimated.View
        layout={layout}
        onLayout={(event) => recordMobileLayout(diagnostic, "today-blocks.card", event)}
        style={[styles.card, { backgroundColor: theme.surface }]}
      >
        {wide ? (
          <ScrollView nestedScrollEnabled style={styles.wideHistory} testID="today-wide-history">
            {rows}
          </ScrollView>
        ) : rows}
      </Reanimated.View>
    </View>
  );
}

/** The row a Stop flight lands on lights up and fades back over 700 ms, as in the prototype. */
const ROW_HIGHLIGHT_MS = 700;

function useRowHighlight({ entryId, request }: { entryId: string; request: LandingRequest | null }): SharedValue<number> {
  const highlight = useSharedValue(0);
  const played = useRef<number | null>(null);
  useEffect(() => {
    if (!request || played.current === request.token) return;
    if (!request.entryIds?.includes(entryId) || Date.now() - request.requestedAt > POP_REQUEST_TTL_MS) return;
    played.current = request.token;
    highlight.value = 1;
    highlight.value = withTiming(0, { duration: ROW_HIGHLIGHT_MS, reduceMotion: ReduceMotion.Never });
  }, [entryId, highlight, request]);
  return highlight;
}

export const TodayBlockRow = memo(function TodayBlockRow({
  activeTimerRunning,
  blockSeconds,
  child = false,
  count,
  deletable,
  diagnostic,
  divider,
  durationSeconds,
  entry,
  expanded,
  icon,
  meta,
  onDelete,
  onOpen,
  onReplay,
  reduceMotion,
  rowLanding,
  parts,
  rowPop = null,
  spokenLabel,
  startAgain = true,
  theme,
  title: titleOverride,
}: {
  activeTimerRunning: boolean;
  blockSeconds: number;
  child?: boolean;
  count: number;
  deletable: boolean;
  diagnostic?: MobileAccessibilityDiagnostic;
  divider: boolean;
  durationSeconds: number;
  entry: Entry;
  /** Set for a group of repeats: tapping opens or closes it instead of editing. */
  expanded?: boolean;
  icon: string | null;
  meta: string;
  onDelete: () => void;
  onOpen: () => void;
  onReplay: () => void;
  reduceMotion: boolean;
  rowLanding: LandingRequest | null;
  rowPop?: LandingRequest | null;
  /** A named pattern's parts, oldest first: a thin strip under the meta line, each as long as its time. */
  parts?: { entry: Entry; seconds: number }[];
  /** Read by VoiceOver: title, times read "to", activity, place and tags. */
  spokenLabel: string;
  /** False for a named pattern: Start again is not offered on a group of trips (PRD D19 A9). */
  startAgain?: boolean;
  theme: MobileTheme;
  /** A named pattern's name in place of the block's own title. */
  title?: string;
}) {
  const { width } = useWindowDimensions();
  const live = !entry.stoppedAt;
  const replayable = startAgain && !live && canStartAgain(entry);
  const title = titleOverride ?? rowTitle(entry);
  const duration = rowDuration(durationSeconds);
  const offset = useSharedValue(0);
  const base = useSharedValue(0);
  const armed = useSharedValue(0);
  const flyOut = -Math.max(width, 400) * 1.1;

  // The Dashboard's deletion owner plays the delete haptic once the deletion is accepted.
  const commitDelete = useCallback(() => onDelete(), [onDelete]);
  const commitReplay = useCallback(() => onReplay(), [onReplay]);
  const tick = useCallback(() => playHaptic("tick"), []);

  const pan = useMemo(() => Gesture.Pan()
    .activeOffsetX([-8, 8])
    .failOffsetY([-10, 10])
    .onStart(() => {
      "worklet";
      // A row grabbed while it springs home continues from where it is.
      base.value = offset.value;
    })
    .onUpdate((event) => {
      "worklet";
      let dx = base.value + event.translationX;
      if (live || (dx > 0 && !replayable) || (dx < 0 && !deletable)) {
        dx = Math.max(Math.min(dx, LIVE_RESISTANCE.limit), -LIVE_RESISTANCE.limit) * LIVE_RESISTANCE.factor;
      }
      offset.value = dx;
      // Arming needs this gesture's own full travel and the row shown past the threshold, so a
      // row re-grabbed while it springs home commits neither on a short nudge nor on a reversal.
      const travel = event.translationX;
      const next = !live && replayable && travel > ROW_SWIPE_COMMIT && dx > ROW_SWIPE_COMMIT
        ? 1
        : !live && deletable && travel < -ROW_SWIPE_COMMIT && dx < -ROW_SWIPE_COMMIT
          ? -1
          : 0;
      if (next !== armed.value) {
        armed.value = next;
        if (next !== 0) runOnJS(tick)();
      }
    })
    .onEnd((_event, success) => {
      "worklet";
      const state = success ? armed.value : 0;
      armed.value = 0;
      if (state === -1) {
        if (reduceMotion) {
          offset.value = 0;
        } else {
          offset.value = withSequence(
            withTiming(flyOut, { duration: 180, easing: Easing.in(Easing.quad) }),
            withDelay(DELETE_SETTLE_MS, withSpring(0, BLOCKS_SPRING.land)),
          );
        }
        runOnJS(commitDelete)();
        return;
      }
      offset.value = reduceMotion
        ? withTiming(0, { duration: 120, reduceMotion: ReduceMotion.Never })
        : withSpring(0, BLOCKS_SPRING.land);
      if (state === 1) runOnJS(commitReplay)();
    })
    .onFinalize(() => {
      "worklet";
      armed.value = 0;
    }), [armed, base, commitDelete, commitReplay, deletable, flyOut, live, offset, reduceMotion, replayable, tick]);

  const highlight = useRowHighlight({ entryId: entry.id, request: rowPop });
  // Theme colours stay out of the UI-thread styles (production TF121, 16 Oct 2026: after the system
  // appearance changed in the background the row kept its light surface under dark text until the
  // app restarted). The surface is a plain style, which always follows the theme; the highlight is
  // a `surfaceMuted` layer whose opacity alone is animated.
  const mainStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: offset.value }],
  }));
  const highlightStyle = useAnimatedStyle(() => ({ opacity: highlight.value }));
  const leftStyle = useAnimatedStyle(() => ({ opacity: offset.value > 0 ? 1 : 0 }));
  const rightStyle = useAnimatedStyle(() => ({ opacity: offset.value < 0 ? 1 : 0 }));

  const spoken = spokenDuration(durationSeconds);
  const label = count > 1
    ? titleOverride
      ? `${expanded ? "Collapse" : "Expand"} ${title}, ${count} parts. ${spokenLabel}, ${spoken}`
      : `${expanded ? "Collapse" : "Expand"} ${count} ${title} blocks. ${spokenLabel}, ${spoken}`
    : `${spokenLabel}, ${spoken}`;
  const actions = [
    ...(replayable ? [{ name: "startAgain", label: activeTimerRunning ? `Switch to ${title}` : "Start again" }] : []),
    ...(deletable ? [{ name: "delete", label: count > 1 ? `Delete ${count} ${title} blocks` : `Delete ${title}` }] : []),
  ];

  return (
    <View
      onLayout={(event) => recordMobileLayout(diagnostic, `today-blocks.row.${entry.id}`, event)}
      style={styles.row}>
      {replayable ? (
        <Reanimated.View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.under, styles.underLeft, { backgroundColor: theme.accent }, leftStyle]}
        >
          <DayframeIcon color={theme.onAccent} glyph={DAYFRAME_APP_ICONS.startAgain} size={20} />
          <Text style={[styles.underText, { color: theme.onAccent }]}>Start again</Text>
        </Reanimated.View>
      ) : null}
      {deletable ? (
        <Reanimated.View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.under, styles.underRight, { backgroundColor: theme.danger }, rightStyle]}
        >
          <Text style={[styles.underText, { color: theme.onDanger }]}>Delete</Text>
          <DayframeIcon color={theme.onDanger} glyph={DAYFRAME_APP_ICONS.delete} size={20} />
        </Reanimated.View>
      ) : null}
      <GestureDetector gesture={pan}>
        <Reanimated.View style={[{ backgroundColor: theme.surface }, mainStyle]} testID={`today-block-surface-${entry.id}`}>
          <Reanimated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, { backgroundColor: theme.surfaceMuted }, highlightStyle]}
          />
          <Pressable
            accessibilityActions={actions.length ? actions : undefined}
            accessibilityLabel={label}
            accessibilityRole="button"
            accessibilityState={count > 1 ? { expanded } : undefined}
            onAccessibilityAction={(event) => {
              if (event.nativeEvent.actionName === "startAgain" && replayable) onReplay();
              if (event.nativeEvent.actionName === "delete" && deletable) onDelete();
            }}
            onPress={onOpen}
            style={({ pressed }) => [styles.main, child ? styles.mainChild : null, pressed ? styles.pressed : null]}
            testID={`today-block-${child ? "child" : "row"}-${entry.id}`}
          >
            {count > 1 ? (
              <View style={[styles.count, { backgroundColor: theme.surfaceMuted }]}>
                <Text
                  {...mobileTextProps("counter")}
                  onLayout={(event) => recordMobileLayout(diagnostic, `today-blocks.count.${entry.id}.frame`, event)}
                  onTextLayout={(event) => recordMobileTextLayout(diagnostic, `today-blocks.count.${entry.id}`, event, "counter", styles.countText)}
                  style={[styles.countText, { color: theme.textPrimary }]}
                >
                  {count}
                </Text>
              </View>
            ) : null}
            <View style={styles.blockSlot}>
              <ActivityBlockMark
                categoryColor={entry.categoryColor ?? entry.categoryId ?? null}
                categoryIcon={icon}
                categoryName={entry.categoryName ?? null}
                entryId={entry.id}
                // Only the group's own row is a landing place: an expanded child shows the same entry.
                flightNode={child ? undefined : rowFlightNode(entry.id)}
                height={rowBlockHeight(blockSeconds)}
                landing={rowLanding}
                pop={rowPop}
                reduceMotion={reduceMotion}
                theme={theme}
                width={ROW_BLOCK.width}
              />
            </View>
            <View style={styles.text}>
              <Text
                {...mobileTextProps("itemTitle")}
                numberOfLines={1}
                onLayout={(event) => recordMobileLayout(diagnostic, `today-blocks.title.${entry.id}.frame`, event)}
                onTextLayout={(event) => recordMobileTextLayout(diagnostic, `today-blocks.title.${entry.id}`, event, "itemTitle", styles.title)}
                style={[styles.title, { color: theme.textPrimary }]}
              >
                {title}
              </Text>
              <Text
                {...mobileTextProps("metadata")}
                numberOfLines={1}
                onLayout={(event) => recordMobileLayout(diagnostic, `today-blocks.meta.${entry.id}.frame`, event)}
                onTextLayout={(event) => recordMobileTextLayout(diagnostic, `today-blocks.meta.${entry.id}`, event, "metadata", styles.meta)}
                style={[styles.meta, { color: theme.textSecondary }]}
              >
                {meta}
              </Text>
              {parts?.length ? <PartsStrip parts={parts} theme={theme} /> : null}
            </View>
            <Text
              {...mobileTextProps("numeric")}
              onLayout={(event) => recordMobileLayout(diagnostic, `today-blocks.duration.${entry.id}.frame`, event)}
              onTextLayout={(event) => recordMobileTextLayout(diagnostic, `today-blocks.duration.${entry.id}`, event, "numeric", styles.duration)}
              style={[styles.duration, { color: live ? theme.accent : theme.textPrimary }]}
            >
              {duration}
            </Text>
          </Pressable>
        </Reanimated.View>
      </GestureDetector>
      {/* Last, so it draws above the opaque swipe surface; it belongs to the row, so it stays put while the
          surface slides and after a cancelled swipe springs back. Past the block (a child row is indented 16). */}
      {divider ? <InsetDivider color={theme.border} edge="top" start={child ? DIVIDER_INSET_PAST_BLOCK + 16 : DIVIDER_INSET_PAST_BLOCK} /> : null}
    </View>
  );
});

/** A named pattern's parts as one thin strip of activity colours, each as long as its time. */
function PartsStrip({ parts, theme }: { parts: { entry: Entry; seconds: number }[]; theme: MobileTheme }) {
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.strip} testID="today-block-parts">
      {parts.map(({ entry, seconds }) => (
        <View
          key={entry.id}
          style={[styles.stripPart, {
            backgroundColor: blockColorsFor(entry.categoryColor ?? entry.categoryId ?? entry.categoryName, theme.mode, entry.categoryName ?? "").fill,
            flexGrow: Math.max(1, seconds)
          }]}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 10 },
  head: { alignItems: "baseline", flexDirection: "row", gap: 12, justifyContent: "space-between" },
  heading: { flexShrink: 1, fontSize: 17, fontWeight: "600", letterSpacing: -0.2 },
  wideHeading: { fontWeight: "700" },
  wideHistory: { height: QUICK_START_MOSAIC.wideHeight },
  caption: { fontSize: 13 },
  card: { borderRadius: DAYFRAME_BLOCKS.radius.phoneCard, overflow: "hidden" },
  empty: { gap: 2, minHeight: 64, justifyContent: "center", paddingHorizontal: 16, paddingVertical: 10 },
  row: { overflow: "hidden" },
  under: { alignItems: "center", bottom: 0, flexDirection: "row", gap: 8, left: 0, paddingHorizontal: 22, position: "absolute", right: 0, top: 0 },
  underLeft: { justifyContent: "flex-start" },
  underRight: { justifyContent: "flex-end" },
  underText: { fontSize: 14, fontWeight: "500" },
  main: { alignItems: "center", flexDirection: "row", gap: 12, minHeight: 64, paddingLeft: 14, paddingRight: 16, paddingVertical: 10 },
  mainChild: { minHeight: 56, paddingLeft: 30 },
  pressed: { opacity: 0.82 },
  count: { alignItems: "center", borderRadius: 14, height: 28, justifyContent: "center", minWidth: 28, paddingHorizontal: 6 },
  countText: { fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] },
  blockSlot: { alignItems: "center", justifyContent: "center", width: ROW_BLOCK.width },
  text: { flex: 1, minWidth: 0 },
  title: { fontSize: 15, fontWeight: "500" },
  meta: { fontSize: 12.5, fontVariant: ["tabular-nums"] },
  duration: { fontSize: 14, fontVariant: ["tabular-nums"], fontWeight: "600" },
  strip: { flexDirection: "row", gap: 2, height: 4, marginTop: 6 },
  stripPart: { borderRadius: 2, flexBasis: 0, minWidth: 4 },
});
