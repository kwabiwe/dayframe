import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { DAYFRAME_APP_ICONS, DAYFRAME_BLOCKS } from "@dayframe/shared";
import { InsetDivider } from "../InsetDivider";
import { DayframeIcon } from "@/components/icons/DayframeIcon";
import type { MobileTheme } from "@/lib/mobileTheme";
import type { NativeCalendarPresentationEntry } from "@/lib/nativeCalendarPresentation";
import { mobileTextProps } from "@/lib/mobileTypography";

export function CalendarDayInspector({ title, entries, total, theme, onClose, onOpen, selectedEntry }: {
  title: string;
  entries: readonly NativeCalendarPresentationEntry[];
  total: string;
  theme: MobileTheme;
  onClose: () => void;
  onOpen: (entry: NativeCalendarPresentationEntry) => void;
  selectedEntry?: NativeCalendarPresentationEntry;
}) {
  return (
    <View style={[styles.pane, { backgroundColor: theme.surfaceRaised, borderColor: theme.border, shadowColor: theme.shadow }]}
      testID="calendar-day-inspector">
      <View style={styles.header}>
        <Text {...mobileTextProps("sectionHeading")} accessibilityRole="header"
          style={[styles.heading, { color: theme.textPrimary }]}>{title}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Close day details" onPress={onClose}
          style={[styles.close, { backgroundColor: theme.surfaceMuted }]}>
          <DayframeIcon glyph={DAYFRAME_APP_ICONS.close} color={theme.textPrimary} size={20} />
        </Pressable>
      </View>
      <Text {...mobileTextProps("metadata")} style={{ color: theme.textSecondary }}>{total}</Text>
      {selectedEntry ? (
        <Pressable accessibilityRole="button" accessibilityLabel={`Edit ${selectedEntry.title}`}
          onPress={() => onOpen(selectedEntry)} style={[styles.row, { backgroundColor: theme.surfaceMuted }]}>
          <View style={[styles.mark, { backgroundColor: selectedEntry.color }]} accessibilityElementsHidden />
          <View style={styles.labels}>
            <Text {...mobileTextProps("control")} style={[styles.name, { color: theme.textPrimary }]}>{selectedEntry.title}</Text>
            <Text {...mobileTextProps("metadata")} style={{ color: theme.textSecondary }}>{selectedEntry.meta}</Text>
          </View>
          <DayframeIcon glyph={DAYFRAME_APP_ICONS.next} color={theme.textSecondary} size={16} />
        </Pressable>
      ) : null}
      <FlatList
        keyboardShouldPersistTaps="handled"
        data={entries.filter((entry) => entry.entryId !== selectedEntry?.entryId)}
        keyExtractor={(entry) => entry.entryId}
        contentContainerStyle={styles.rows}
        ListEmptyComponent={selectedEntry ? null : <Text style={{ color: theme.textSecondary }}>No blocks for this day.</Text>}
        renderItem={({ item }) => (
          <Pressable accessibilityRole="button" accessibilityLabel={item.accessibilityLabel} onPress={() => onOpen(item)}
            style={styles.row}>
            <View style={[styles.mark, { backgroundColor: item.isReview ? theme.warning : item.color }]} accessibilityElementsHidden />
            <View style={styles.labels}>
              <Text style={[styles.name, { color: theme.textPrimary }]}>{item.title}</Text>
              {item.meta ? <Text style={{ color: theme.textSecondary }}>{item.meta}</Text> : null}
              {item.placeText ? <Text style={{ color: theme.textSecondary }}>{item.placeText}</Text> : null}
            </View>
            <InsetDivider color={theme.border} edge="bottom" start={24} end={9} />
          </Pressable>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  pane: {
    position: "absolute", right: 17, top: 54, width: 300, maxWidth: "95%", maxHeight: "83%", padding: 14, gap: 6,
    borderWidth: StyleSheet.hairlineWidth, borderRadius: DAYFRAME_BLOCKS.radius.phoneCard,
    shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.28, shadowRadius: 12, zIndex: 2,
  },
  header: { flexDirection: "row", alignItems: "center", gap: 8 },
  heading: { flex: 1, fontSize: 19, fontWeight: "700" },
  close: { width: 44, height: 44, borderRadius: DAYFRAME_BLOCKS.radius.pill, justifyContent: "center", alignItems: "center" },
  rows: { paddingTop: 4 },
  row: { padding: 9, minHeight: 44, borderRadius: 10, flexDirection: "row", alignItems: "center", gap: 8 },
  mark: { alignSelf: "stretch", width: 4, borderRadius: 2 },
  labels: { flex: 1, gap: 3 },
  name: { fontWeight: "600" }
});
