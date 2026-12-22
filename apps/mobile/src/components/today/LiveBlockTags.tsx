import { memo, useState } from "react";
import { StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { MOBILE_TEXT_CAP, mobileTextProps } from "../../lib/mobileTypography";
import { colorWithAlpha } from "./todayBlocksLayout";

const gap = 6;
const empty: readonly string[] = [];

// Keep tag order. A complete row doesn't need the overflow chip, even if the
// penultimate prefix would have been too wide with a counter.
export function visibleTagCount(width: number, widths: readonly number[], counters: readonly number[]) {
  let used = 0;
  let visible = 0;
  for (const [index, chip] of widths.entries()) {
    used += (index ? gap : 0) + chip;
    if (used > width) break;
    const hidden = widths.length - index - 1;
    if (!hidden || used + gap + counters[String(hidden).length - 1] <= width) visible = index + 1;
  }
  return visible;
}

type Tags = { names?: readonly string[]; color: string };

// The live clock ticks every second. Only remeasure on content or layout changes.
export const LiveBlockTags = memo(function LiveBlockTags({ names = empty, color }: Tags) {
  const { fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const height = Math.ceil(16 * Math.min(fontScale, MOBILE_TEXT_CAP.metadata)) + 6;
  return (
    <View
      accessibilityElementsHidden
      pointerEvents="none"
      testID="today-live-tags"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={{ height, overflow: "hidden" }}
    >
      {names.length > 0 && width > 0 && (
        <MeasuredTags key={JSON.stringify([names, width, fontScale])} names={names} color={color} width={width} />
      )}
    </View>
  );
});

function MeasuredTags({ names, color, width }: Required<Tags> & { width: number }) {
  const [sizes, setSizes] = useState<Record<number, number>>({});
  const labels = names.map((name) => "#" + name.replace(/^#/, ""));
  // Tabular digits let us measure once for each possible counter length.
  const counters = Array.from({ length: String(names.length).length }, (_, i) => "+" + "0".repeat(i + 1));
  const ready = Object.keys(sizes).length === names.length + counters.length;
  const count = ready
    ? visibleTagCount(width, names.map((_, i) => sizes[i]), counters.map((_, i) => sizes[names.length + i]))
    : 0;
  const hidden = names.length - count;
  const shown = labels.slice(0, count);
  if (hidden) shown.push("+" + hidden);
  const tint = { color, backgroundColor: colorWithAlpha(color, 0.14) };
  const tagLimit = { maxWidth: Math.min(150, Math.floor(width * 0.55)) };

  return (
    <View style={[styles.row, !ready && styles.measure]}>
      {(ready ? shown : labels.concat(counters)).map((label, i) => (
        <Text
          key={`${i}:${label}`}
          {...mobileTextProps("metadata")}
          numberOfLines={1}
          ellipsizeMode="tail"
          onLayout={ready ? undefined : (event) => {
            const measured = event.nativeEvent.layout.width;
            setSizes((prev) => prev[i] === measured ? prev : { ...prev, [i]: measured });
          }}
          style={[styles.chip, tint, label.startsWith("#") && tagLimit]}
        >
          {label}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", gap, alignItems: "center", height: "100%" },
  measure: { opacity: 0 },
  chip: {
    flexShrink: 0, overflow: "hidden", borderRadius: 7, paddingHorizontal: 9, paddingVertical: 3,
    fontSize: 12, lineHeight: 16, fontWeight: "600", fontVariant: ["tabular-nums"],
  },
});
