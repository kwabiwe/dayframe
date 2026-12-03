import { useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, type ScrollView, StyleSheet, Text, View } from "react-native";
import Animated from "react-native-reanimated";
import { DAYFRAME_APP_ICONS, DAYFRAME_BLOCKS, formatClockTime } from "@dayframe/shared";
import { DayframeIcon } from "@/components/icons/DayframeIcon";
import {
  buildNativeCalendarBridgeState,
  type NativeCalendarBridgeState,
  type NativeCalendarPresentationEntry,
} from "@/lib/nativeCalendarPresentation";
import { formatLocaleDate } from "@/lib/localeDateFormat";
import { MOBILE_DISPLAY_FONT, mobileTextProps } from "@/lib/mobileTypography";
import type { MobileTheme } from "@/lib/mobileTheme";
import {
  CALENDAR_OVERVIEW_HOUR_HEIGHT as HOUR_HEIGHT,
  calendarOverviewBlockGeometry,
  calendarOverviewDayKeys,
  offsetDayKey,
} from "@/lib/calendarOverview";
import { TodayPullBlocks, usePullRefreshOffset } from "../today/TodayPullBlocks";
import { CalendarDayInspector } from "./CalendarDayInspector";

const GUTTER_WIDTH = 54;
type OverviewInput = Parameters<typeof buildNativeCalendarBridgeState>[0];

export type WideCalendarMode = "day" | "overview" | "list";

type CalendarToolbarProps = {
  count: 3 | 7;
  mode: WideCalendarMode;
  onChange: (mode: WideCalendarMode) => void;
  theme: MobileTheme;
};

export function CalendarToolbar({ count, heading, mode, onChange, onNavigate, onToday, theme }: CalendarToolbarProps & {
  heading: string;
  onNavigate: (direction: -1 | 1) => void;
  onToday: () => void;
}) {
  const modes = [["day", "Day"], ["overview", count === 7 ? "Week" : "3 days"], ["list", "List"]] as const;
  const navigation = (direction: -1 | 1) => (
    <Pressable accessibilityRole="button" accessibilityLabel={direction < 0 ? "Previous dates" : "Next dates"}
      onPress={() => onNavigate(direction)} style={styles.arrow}>
      <View style={direction < 0 ? styles.flipped : undefined}>
        <DayframeIcon size={20} glyph={DAYFRAME_APP_ICONS.next} color={theme.textPrimary} />
      </View>
    </Pressable>
  );
  return (
    <View style={styles.toolbar} testID="calendar-wide-toolbar">
      <Text {...mobileTextProps("sectionHeading")} accessibilityRole="header"
        style={[styles.heading, { color: theme.textPrimary }]}>{heading}</Text>
      <View style={styles.toolbarControls}>
        <View style={[styles.selector, { backgroundColor: theme.surfaceMuted }]} testID="calendar-view-selector">
          {modes.map(([value, title]) => (
            <Pressable key={value} accessibilityRole="button" accessibilityState={{ selected: mode === value }}
              onPress={() => onChange(value)} style={[styles.segment, mode === value && { backgroundColor: theme.surface }]}
              testID={`calendar-view-${value}`}>
              <Text {...mobileTextProps("control")} style={[styles.control, { color: mode === value ? theme.textPrimary : theme.textSecondary }]}>{title}</Text>
            </Pressable>
          ))}
        </View>
        <View style={styles.navigation} testID="calendar-date-navigation">
          {navigation(-1)}
          <Pressable accessibilityRole="button" onPress={onToday}
            style={[styles.segment, { backgroundColor: theme.surface }]}>
            <Text {...mobileTextProps("control")} style={[styles.control, { color: theme.textPrimary }]}>Today</Text>
          </Pressable>
          {navigation(1)}
        </View>
      </View>
    </View>
  );
}

export function CalendarOverview({ count, input, selectedBridge, onChangeMode, onOpen, onRefresh, onSelectDay, onToday, refreshing }: {
  count: 3 | 7;
  input: OverviewInput;
  onChangeMode: CalendarToolbarProps["onChange"];
  selectedBridge: NativeCalendarBridgeState;
  onOpen: (entry: NativeCalendarPresentationEntry, day: NativeCalendarBridgeState) => void;
  onRefresh: () => void;
  refreshing: boolean;
  onSelectDay: (dayKey: string) => void;
  onToday: () => void;
}) {
  const { theme, selectedDayKey, now, reduceMotion } = input;
  const { clockFormat } = selectedBridge.model;
  const [anchorDayKey, setAnchorDayKey] = useState(selectedDayKey);
  const anchorDays = useMemo(() => calendarOverviewDayKeys(anchorDayKey, count), [anchorDayKey, count]);
  const dayKeys = anchorDays.includes(selectedDayKey) ? anchorDays : calendarOverviewDayKeys(selectedDayKey, count);
  if (!anchorDays.includes(selectedDayKey)) setAnchorDayKey(selectedDayKey);
  const days = useMemo(() => dayKeys.map((key) => (
    key === selectedDayKey ? selectedBridge : buildNativeCalendarBridgeState({ ...input, selectedDayKey: key })
  )), [dayKeys, input, selectedBridge, selectedDayKey]);
  const [inspecting, setInspecting] = useState<{ dayKey: string; entryId: string | null } | null>(null);
  const { scrollY, onScroll } = usePullRefreshOffset();
  const scrollView = useRef<ScrollView>(null);
  const initialOffset = useRef({ x: 0, y: 7 * HOUR_HEIGHT });
  const inspectionDay = inspecting?.dayKey === selectedDayKey
    ? days.find(({ model }) => model.selectedDayKey === inspecting.dayKey) : null;
  const inspected = inspectionDay?.model.entries.find(({ entryId }) => entryId === inspecting?.entryId);
  const dateLabel = (day: NativeCalendarBridgeState) => formatLocaleDate(
    new Date(day.model.dayStartMs), { day: "numeric", month: "short" },
  );
  const heading = `${dateLabel(days[0])} – ${dateLabel(days[days.length - 1])}`;
  const openDay = (dayKey: string, entryId: string | null) => {
    onSelectDay(dayKey);
    setInspecting({ dayKey, entryId });
  };
  return (
    <View style={styles.overview} testID={`calendar-overview-${count}`}>
      <CalendarToolbar count={count} heading={heading} mode="overview" onChange={onChangeMode}
        onNavigate={(direction) => {
          setInspecting(null);
          onSelectDay(offsetDayKey(anchorDayKey, direction * count));
        }}
        onToday={() => {
          const current = new Date();
          scrollView.current?.scrollTo({ y: Math.max(0, (current.getHours() - 2) * HOUR_HEIGHT), animated: !reduceMotion });
          setInspecting(null);
          onToday();
        }}
        theme={theme}
      />
      <View style={[styles.grid, { backgroundColor: theme.surface }]}>
        <View style={[styles.dates, { borderBottomColor: theme.border }]}>
          <View style={styles.gutter} />
          {days.map(({ model }) => {
            const label = model.weekDays.find(({ dayKey }) => dayKey === model.selectedDayKey);
            return (
              <Pressable key={model.selectedDayKey} accessibilityRole="button"
                accessibilityLabel={label?.accessibilityLabel}
                accessibilityState={{ selected: model.selectedDayKey === selectedDayKey }}
                onPress={() => openDay(model.selectedDayKey, null)}
                style={[styles.date, { borderLeftColor: theme.border },
                  model.selectedDayKey === selectedDayKey && { backgroundColor: theme.surfaceMuted }]}>
                <Text {...mobileTextProps("metadata")} style={{ color: theme.textSecondary }}>
                  {formatLocaleDate(new Date(model.dayStartMs), { weekday: "short" })}
                </Text>
                <Text {...mobileTextProps("control")} style={[styles.control, { color: label?.isToday ? theme.accentText : theme.textPrimary }]}>
                  {label?.dayNumber}
                </Text>
                {label?.checkCount ? <View style={[styles.checkDot, { backgroundColor: theme.warning }]} /> : null}
              </Pressable>
            );
          })}
        </View>
        <View style={styles.timelineViewport}>
          <TodayPullBlocks refreshing={refreshing} reduceMotion={reduceMotion} scrollY={scrollY}
            theme={theme} topOffset={3} testID="calendar-overview-pull-blocks" />
          <Animated.ScrollView ref={scrollView} contentOffset={initialOffset.current} onScroll={onScroll} scrollEventThrottle={16}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="transparent" colors={["transparent"]} />}>
            <View style={styles.timeline}>
              {Array.from({ length: 24 }, (_, hour) => (
                <View key={hour} pointerEvents="none" style={[styles.hour, { top: hour * HOUR_HEIGHT, borderTopColor: theme.border }]}>
                  <Text {...mobileTextProps("metadata")} style={[styles.hourText, { color: theme.textSecondary }]}>
                    {formatClockTime(new Date(2000, 0, 1, hour), clockFormat)}
                  </Text>
                </View>
              ))}
              <View style={styles.columns}>
                {days.map((day) => (
                  <View key={day.model.selectedDayKey} style={[styles.column, { borderLeftColor: theme.border }]}>
                    {day.model.entries.map((entry) => {
                      const { top, height } = calendarOverviewBlockGeometry(entry, day.model, now, StyleSheet.hairlineWidth);
                      const isSelected = inspectionDay === day && inspected?.entryId === entry.entryId;
                      const blockColor = entry.isReview ? theme.warning : entry.color;
                      return (
                        <Pressable key={entry.entryId} accessibilityRole="button" accessibilityLabel={entry.accessibilityLabel}
                          accessibilityState={{ selected: isSelected }} onPress={() => {
                            if (entry.isReview) onOpen(entry, day);
                            else openDay(day.model.selectedDayKey, entry.entryId);
                          }}
                          style={[styles.block, {
                            top, height, left: `${entry.offsetFraction * 100}%`, width: `${entry.widthFraction * 100}%`,
                          }]}>
                          {height < 18 ? (
                            <View style={[styles.shortBlock, { backgroundColor: entry.asking ? theme.warning : blockColor }]} />
                          ) : <View style={[styles.blockInner, {
                            backgroundColor: entry.isReview ? theme.surfaceMuted : theme.surfaceRaised,
                            borderColor: isSelected ? theme.textPrimary : entry.isReview ? theme.warning : "transparent",
                            borderStyle: entry.isReview ? "dashed" : "solid",
                          }]}>
                            {!entry.isReview ? <View style={[StyleSheet.absoluteFill, { backgroundColor: entry.color, opacity: 0.22 }]} /> : null}
                            <View style={[styles.blockAccent, { backgroundColor: blockColor }]} />
                            {entry.asking ? <View style={[styles.askingDot, { backgroundColor: theme.warning }]} /> : null}
                            <Text {...mobileTextProps("metadata")} numberOfLines={1}
                              style={[styles.blockTitle, { color: theme.textPrimary }]}>{entry.title}</Text>
                            {height >= 44 && entry.widthFraction >= 0.5 ? (
                              <Text {...mobileTextProps("metadata")} numberOfLines={1} style={[styles.blockMeta, { color: theme.textPrimary }]}>
                                {entry.detailLines?.find(({ glyph }) => glyph === "time")?.text ?? entry.meta}
                              </Text>
                            ) : null}
                          </View>}
                        </Pressable>
                      );
                    })}
                    {day.model.selectedDayKey === day.model.todayKey ? (
                      <View pointerEvents="none" accessibilityElementsHidden
                        style={[styles.now, { top: (new Date(now).getHours() * 60 + new Date(now).getMinutes()) * HOUR_HEIGHT / 60,
                          backgroundColor: theme.accent }]} />
                    ) : null}
                  </View>
                ))}
              </View>
            </View>
          </Animated.ScrollView>
        </View>
        {inspectionDay ? (
          <CalendarDayInspector
            entries={inspectionDay.model.entries}
            onClose={() => setInspecting(null)}
            onOpen={(entry) => onOpen(entry, inspectionDay)}
            selectedEntry={inspected}
            theme={theme}
            title={formatLocaleDate(new Date(inspectionDay.model.dayStartMs), { weekday: "short", day: "numeric", month: "long" })}
            total={`${inspectionDay.model.loggedLabel} logged`}
          />
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overview: { flex: 1, gap: 8, paddingHorizontal: 16, paddingBottom: 8 },
  toolbar: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 16, rowGap: 8 },
  toolbarControls: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12 },
  navigation: { flexDirection: "row", alignItems: "center", gap: 2 },
  heading: { flexGrow: 1, flexShrink: 0, fontFamily: MOBILE_DISPLAY_FONT.bold, fontSize: 22 },
  selector: { flexDirection: "row", padding: 3,
    borderRadius: DAYFRAME_BLOCKS.radius.pill, gap: 2 },
  segment: { minHeight: 44, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", borderRadius: DAYFRAME_BLOCKS.radius.pill },
  control: { fontWeight: "700", fontSize: 14 },
  arrow: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  flipped: { transform: [{ rotate: "180deg" }] },
  grid: { flex: 1, borderRadius: DAYFRAME_BLOCKS.radius.phoneCard, overflow: "hidden" },
  dates: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth },
  date: { flex: 1, minHeight: 49, gap: 5, justifyContent: "center", alignItems: "center", flexDirection: "row", borderLeftWidth: StyleSheet.hairlineWidth },
  checkDot: { width: 7, height: 7, borderRadius: 4 },
  timelineViewport: { flex: 1 },
  timeline: { height: 24 * HOUR_HEIGHT, paddingLeft: GUTTER_WIDTH },
  gutter: { width: GUTTER_WIDTH },
  hour: { position: "absolute", left: 0, right: 0, borderTopWidth: StyleSheet.hairlineWidth },
  hourText: { fontSize: 10, paddingTop: 3, textAlign: "center", width: GUTTER_WIDTH },
  columns: { flex: 1, flexDirection: "row" },
  column: { flex: 1, borderLeftWidth: StyleSheet.hairlineWidth },
  block: { position: "absolute", paddingHorizontal: 2 },
  shortBlock: { flex: 1, borderRadius: 2 },
  blockInner: { flex: 1, overflow: "hidden", justifyContent: "center", borderWidth: 1, borderRadius: 7, paddingLeft: 8, paddingRight: 4 },
  blockAccent: { position: "absolute", width: 3, left: 1, top: 3, bottom: 3, borderRadius: 2 },
  blockTitle: { fontSize: 12, fontWeight: "700" },
  askingDot: { width: 6, height: 6, borderRadius: 3, position: "absolute", top: 4, right: 4 },
  blockMeta: { fontSize: 11 },
  now: { height: 2, left: 0, right: 0, position: "absolute" },
});
