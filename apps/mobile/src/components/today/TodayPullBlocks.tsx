import { useEffect, useMemo, useState } from "react";
import { Animated, Easing, StyleSheet } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Reanimated, {
  ReduceMotion,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { blockColorsFor, type DayframePaletteKey } from "@dayframe/shared";
import type { MobileTheme } from "../../lib/mobileTheme";

// The prototype's pull-to-refresh: six small blocks that stack up as you pull and pulse while a
// deliberate refresh runs (design/blocks/ios.html .ptr).
export const PULL_BLOCKS: readonly { color: DayframePaletteKey; height: number }[] = [
  { color: "violet", height: 18 },
  { color: "lime", height: 30 },
  { color: "blue", height: 40 },
  { color: "amber", height: 24 },
  { color: "rose", height: 14 },
  { color: "sky", height: 34 },
];
/** Pull this far (points past the top) for every block to stand at full height. */
export const PULL_FULL_DISTANCE = 90;
const PULSE = { durationMs: 500, staggerMs: 50, low: 0.4 } as const;

export function pullRefreshColors(mode: MobileTheme["mode"]) {
  return PULL_BLOCKS.map(({ color }) => blockColorsFor(color, mode).fill);
}

export function usePullRefreshOffset() {
  const scrollY = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler({
    onScroll: (event) => { scrollY.value = event.contentOffset.y; },
  });
  return { scrollY, onScroll };
}

/** How tall block `index` stands for a pull of `distance` points (0–1), as in the prototype. */
export function pullBlockScale(distance: number, index: number) {
  "worklet";
  const progress = Math.min(1, Math.max(0, distance / PULL_FULL_DISTANCE));
  return Math.min(1, Math.max(0, progress * 1.6 - index * 0.12));
}

/**
 * The block pull-to-refresh indicator. The native refresh control still owns the pull, the
 * threshold and the held inset (its own spinner is transparent); this reads the list's overscroll
 * on the UI thread. While refreshing the blocks pulse; with Reduce Motion they stand still.
 */
export function TodayPullBlocks({
  refreshing,
  reduceMotion,
  scrollY,
  theme,
  topOffset,
  testID = "today-pull-blocks",
}: {
  refreshing: boolean;
  reduceMotion: boolean;
  /** The list's content offset; negative while pulled past the top. */
  scrollY: SharedValue<number>;
  theme: MobileTheme;
  topOffset?: number;
  testID?: string;
}) {
  // As in the prototype: the row sits just inside the top safe area, blocks standing on its floor.
  const insets = useSafeAreaInsets();
  const top = topOffset ?? insets.top - 6;
  const shown = useSharedValue(refreshing ? 1 : 0);
  useEffect(() => {
    shown.value = withTiming(refreshing ? 1 : 0, { duration: refreshing ? 120 : 200, reduceMotion: ReduceMotion.Never });
  }, [refreshing, shown]);

  // Content scrolled up over the top while a refresh runs covers the blocks, so they fade with it.
  const rowStyle = useAnimatedStyle(() => ({
    opacity: Math.max(shown.value, Math.min(1, Math.max(0, -scrollY.value / PULL_FULL_DISTANCE))) *
      Math.min(1, Math.max(0, 1 - scrollY.value / 20)),
  }));

  return (
    <Reanimated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[styles.row, { top }, rowStyle]}
      testID={testID}
    >
      {PULL_BLOCKS.map((block, index) => (
        <PullBlock
          color={blockColorsFor(block.color, theme.mode).fill}
          height={block.height}
          index={index}
          key={block.color}
          refreshing={refreshing}
          reduceMotion={reduceMotion}
          scrollY={scrollY}
          shown={shown}
        />
      ))}
    </Reanimated.View>
  );
}

function PullBlock({
  color,
  height,
  index,
  reduceMotion,
  refreshing,
  scrollY,
  shown,
}: {
  color: string;
  height: number;
  index: number;
  reduceMotion: boolean;
  refreshing: boolean;
  scrollY: SharedValue<number>;
  shown: SharedValue<number>;
}) {
  const [phase] = useState(() => new Animated.Value(0));
  const pulseStyle = useMemo(() => ({
    transform: [
      { translateY: phase.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0, height * (1 - PULSE.low) / 2, 0] }) },
      { scaleY: phase.interpolate({ inputRange: [0, 0.5, 1], outputRange: [1, PULSE.low, 1] }) },
    ],
  }), [phase, height]);

  useEffect(() => {
    if (!refreshing || reduceMotion) return;
    const animation = Animated.loop(Animated.timing(phase, {
      toValue: 1,
      duration: PULSE.durationMs,
      easing: Easing.inOut(Easing.quad),
      isInteraction: false,
      useNativeDriver: true,
    }));
    const stagger = setTimeout(() => animation.start(), index * PULSE.staggerMs);
    return () => {
      clearTimeout(stagger);
      animation.stop();
      phase.setValue(0);
    };
  }, [index, phase, reduceMotion, refreshing]);

  const pullStyle = useAnimatedStyle(() => {
    const stand = Math.max(pullBlockScale(-scrollY.value, index), shown.value);
    return { transform: [{ translateY: (height * (1 - stand)) / 2 }, { scaleY: stand }] };
  });

  return (
    <Reanimated.View style={[styles.slot, { height }, pullStyle]}>
      <Animated.View style={[styles.block, { backgroundColor: color }, pulseStyle]} />
    </Reanimated.View>
  );
}

const styles = StyleSheet.create({
  row: {
    alignItems: "flex-end",
    flexDirection: "row",
    gap: 4,
    height: 40,
    justifyContent: "center",
    left: 0,
    position: "absolute",
    right: 0,
  },
  slot: { width: 9 },
  block: { ...StyleSheet.absoluteFill, borderRadius: 3 },
});
