import { memo } from "react";
import { StyleSheet, Text, View } from "react-native";
import { blockColorsFor } from "@dayframe/shared";
import { recordMobileLayout, recordMobileTextLayout, type MobileAccessibilityDiagnostic } from "../accessibility/diagnostics";
import type { MobileTheme } from "../../lib/mobileTheme";
import { MOBILE_DISPLAY_FONT, mobileTextProps } from "../../lib/mobileTypography";
import type { GoalFrameSlice } from "../../lib/todayGoalFrame";
import { compactDuration, spokenDuration } from "./todayBlocksLayout";

// Goals over 14 h (up to 24 cells) draw with tighter gaps and corners so the cells stay blocks.
const DENSE_GOAL_CELLS = 14;

function goalLabel(hours: number) {
  return Number.isInteger(hours) ? `${hours}h` : compactDuration(hours * 3600);
}

function spokenGoal(hours: number) {
  return spokenDuration(hours * 3600);
}

/**
 * The top of Today (Blocks prototype): the date as an eyebrow, then the day's tracked total against
 * the daily goal with one cell per goal hour. Read by VoiceOver as one heading and one summary.
 */
/** Memoised: its data changes once a minute, while the header around it re-renders every second. */
export const TodayGoalFrame = memo(function TodayGoalFrame({
  cells,
  dateLabel,
  diagnostic,
  goalHours,
  goalSeconds,
  inline = false,
  percent,
  theme,
  totalSeconds,
}: {
  cells: GoalFrameSlice[][];
  dateLabel: string;
  diagnostic?: MobileAccessibilityDiagnostic;
  goalHours: number;
  /** Framed time that fills the goal; less than the total when an activity doesn't count. */
  goalSeconds?: number;
  inline?: boolean;
  percent: number;
  theme: MobileTheme;
  totalSeconds: number;
}) {
  // Time in activities that don't count (Sleep by default, UIA-043) stays in the total; the line
  // then says how much of it fills the goal.
  const counted = goalSeconds ?? totalSeconds;
  const partial = counted < totalSeconds;
  return (
    <View
      onLayout={(event) => recordMobileLayout(diagnostic, "today.goal", event)}
      style={styles.section}
      testID="today-goal-frame"
    >
      <Text
        {...mobileTextProps("metadata")}
        accessibilityLabel={`Today, ${dateLabel}`}
        accessibilityRole="header"
        onLayout={(event) => recordMobileLayout(diagnostic, "today.goal.date.frame", event)}
        onTextLayout={(event) => recordMobileTextLayout(diagnostic, "today.goal.date", event, "metadata", styles.eyebrow)}
        style={[styles.eyebrow, { color: theme.textMuted }]}
      >
        {dateLabel.toUpperCase()}
      </Text>
      <View
        accessibilityLabel={partial
          ? `${spokenDuration(totalSeconds)} framed, ${spokenDuration(counted)} toward your daily goal of ${spokenGoal(goalHours)}, ${percent} percent.`
          : `${spokenDuration(totalSeconds)} framed. Daily goal ${spokenGoal(goalHours)}, ${percent} percent.`}
        accessible
        style={[styles.goal, inline && styles.inlineGoal]}
      >
        <View style={styles.head}>
          <Text
            {...mobileTextProps("numeric")}
            onLayout={(event) => recordMobileLayout(diagnostic, "today.goal.total.frame", event)}
            onTextLayout={(event) => recordMobileTextLayout(diagnostic, "today.goal.total", event, "numeric", styles.total)}
            style={[styles.total, { color: theme.textPrimary }]}
          >
            {compactDuration(totalSeconds)}
          </Text>
          <Text
            {...mobileTextProps("metadata")}
            onLayout={(event) => recordMobileLayout(diagnostic, "today.goal.of.frame", event)}
            onTextLayout={(event) => recordMobileTextLayout(diagnostic, "today.goal.of", event, "metadata", styles.of)}
            style={[styles.of, { color: theme.textSecondary }]}
          >
            {partial ? `framed · ${compactDuration(counted)} toward ` : "framed of "}
            {goalLabel(goalHours)}
          </Text>
          <Text {...mobileTextProps("metadata")} style={[styles.percent, inline && styles.inlinePercent, { color: theme.textSecondary }]}>
            {percent}%
          </Text>
        </View>
        <View
          onLayout={(event) => recordMobileLayout(diagnostic, "today.goal.cells", event)}
          style={[styles.cells, inline && styles.inlineCells, cells.length > DENSE_GOAL_CELLS && styles.cellsDense]}
        >
          {cells.map((cell, index) => (
            <View key={index} style={[styles.cell, cells.length > DENSE_GOAL_CELLS && styles.cellDense, { backgroundColor: theme.surfaceMuted }]}>
              {cell.map((slice) => (
                <View
                  key={slice.key}
                  style={[
                    { backgroundColor: blockColorsFor(slice.color, theme.mode).fill, flexGrow: slice.fraction, flexBasis: 0 },
                    slice.live ? [styles.live, { borderRightColor: theme.accent }] : null,
                  ]}
                />
              ))}
              {cell.length ? <View style={{ flexBasis: 0, flexGrow: Math.max(0, 1 - cell.reduce((sum, slice) => sum + slice.fraction, 0)) }} /> : null}
            </View>
          ))}
        </View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  section: { gap: 6 },
  eyebrow: { fontSize: 11, fontWeight: "600", letterSpacing: 0.9 },
  goal: { gap: 10 },
  inlineGoal: { flexDirection: "row", alignItems: "center", gap: 16 },
  inlinePercent: { marginLeft: 8 },
  inlineCells: { flex: 1, maxWidth: 640 },
  head: { alignItems: "baseline", columnGap: 8, flexDirection: "row", flexWrap: "wrap" },
  total: { fontFamily: MOBILE_DISPLAY_FONT.extraBold, fontSize: 30, fontVariant: ["tabular-nums"], letterSpacing: -0.9, lineHeight: 34 },
  of: { flexShrink: 1, fontSize: 14 },
  percent: { fontSize: 13, fontWeight: "600", marginLeft: "auto" },
  cells: { columnGap: 4, flexDirection: "row", height: 18 },
  cellsDense: { columnGap: 2 },
  cell: { borderRadius: 5, flex: 1, flexDirection: "row", overflow: "hidden" },
  cellDense: { borderRadius: 3 },
  live: { borderRightWidth: 2 },
});
