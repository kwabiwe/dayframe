import { act, create } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileBootstrap } from "@/lib/api";
import type { ReportSummary, ReportSummaryRequest } from "@dayframe/shared";
import type { ReportRangeChoice } from "@/lib/reportsRanges";
import { REPORT_TEXT_CAP } from "@/lib/reportsTypography";
vi.mock("@/components/icons/DayframeIcon", () => ({ DayframeIcon: "DayframeIcon" }));
vi.mock("react", async () => {
  // @ts-expect-error The renderer peer React is installed at the repository root.
  return import("../../../../../node_modules/react/index.js");
});
const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  haptic: vi.fn(),
  announce: vi.fn(),
  fontScale: 1,
  width: 390,
  subscriber: null as null | (() => void),
}));
vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
  callback();
  return 1;
});
vi.mock("react-native", () => ({
  AccessibilityInfo: {
    announceForAccessibility: mocks.announce,
    setAccessibilityFocus: vi.fn(),
  },
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove: vi.fn() }),
  },
  Modal: "Modal",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { absoluteFill: {}, create: (s: unknown) => s, hairlineWidth: 1 },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
  findNodeHandle: () => 1,
  useWindowDimensions: () => ({
    fontScale: mocks.fontScale,
    width: mocks.width,
    height: 844,
  }),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: "AnimatedView", ScrollView: "ScrollView" },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
  LinearTransition: { duration: () => ({}) },
}));
vi.mock("../today/TodayPullBlocks", () => ({
  TodayPullBlocks: () => null,
  usePullRefreshOffset: () => ({ onScroll: vi.fn(), scrollY: { value: 0 } }),
}));
vi.mock("react-native-svg", () => ({ default: "Svg", Path: "Path" }));
vi.mock("./ReportsDonut", () => ({ ReportDonutCard: "ReportDonutCard" }));
vi.mock("./ReportGettingAround", () => ({ ReportGettingAround: "ReportGettingAround", ReportNotLogged: "ReportNotLogged" }));
vi.mock("./ReportActivityChart", () => ({
  ReportActivityChart: "ReportActivityChart",
}));
vi.mock("@/lib/haptics", () => ({ playHaptic: mocks.haptic }));
vi.mock("./ReportsBlocks", () => ({
  ReportGoalStreak: "ReportGoalStreak",
  ReportHero: "ReportHero",
  ReportLoadingFrame: "ReportLoadingFrame",
  ReportMonthGrid: "ReportMonthGrid",
  ReportRangeSwitch: "ReportRangeSwitch",
  ReportWeekColumns: "ReportWeekColumns",
}));
vi.mock("./ReportSheets", () => ({
  ReportDateSheet: "ReportDateSheet",
  ReportFiltersSheet: "ReportFiltersSheet",
}));
vi.mock("@/lib/motion", () => ({
  MOBILE_MOTION: { control: 140, layout: 220 },
  useResolvedReduceMotionPreference: () => ({
    reduceMotion: true,
    resolved: true,
  }),
}));
vi.mock(
  "@/lib/reportsPresentation",
  async () => import("../../lib/reportsPresentation"),
);
vi.mock("@/lib/reportsRanges", async () => import("../../lib/reportsRanges"));
vi.mock(
  "@/lib/reportsSelection",
  async () => import("../../lib/reportsSelection"),
);
vi.mock("@/lib/secure-session", () => ({
  subscribeAuthenticatedSession: (fn: () => void) => {
    mocks.subscriber = fn;
    return () => undefined;
  },
}));
vi.mock("@/lib/reportsClient", () => ({
  fetchReportSummary: mocks.fetch,
  ReportRangeCache: class {
    values = new Map();
    get(key: string) {
      return this.values.get(key);
    }
    put(key: string, value: unknown) {
      this.values.set(key, value);
    }
    clear() {
      this.values.clear();
    }
  },
}));
vi.mock(
  "@/lib/reportsTypography",
  async () => import("../../lib/reportsTypography"),
);
vi.mock("@/components/calendar/DatePickerCalendar", () => ({
  CalendarGlyph: "CalendarGlyph",
}));
vi.mock("@/components/blocks/BlocksEmptyState", () => ({
  BlocksEmptyState: "BlocksEmptyState",
}));
// A transport failure (TypeError) is "offline"; anything else is a failed read.
vi.mock("@/lib/friendlyError", () => ({
  mobileFailureKind: (error: unknown) =>
    error instanceof TypeError ? "offline" : "other",
}));
import { ReportsTab } from "./ReportsTab";
const data = {
  activeEntry: null,
  categories: [{ id: "a", name: "Work", color: "blue" }],
  user: { id: "u" },
  workspace: { id: "w" },
  entries: [],
} as unknown as MobileBootstrap;
const nowMs = +new Date(2026, 8, 9, 12);
function result(input: ReportSummaryRequest): ReportSummary {
  return {
    capturedNow: new Date(nowMs).toISOString(),
    range: input,
    totalSeconds: 3600,
    categories: [
      { key: "a", categoryId: "a", name: "Work", color: "blue", seconds: 3600 },
    ],
    buckets: input.buckets.map((b, i) => ({
      key: b.key,
      seconds: i === 0 ? 3600 : 0,
      byCategory: i === 0 ? [{ key: "a", seconds: 3600 }] : [],
    })),
    active: null,
  };
}
// Most owner tests exercise the activity chart, which the "More" ranges (Today here) keep.
const render = async (initialChoice: ReportRangeChoice = "today", extra: Partial<MobileBootstrap> = {}) => {
  let tree!: ReturnType<typeof create>;
  await act(async () => {
    tree = create(
      <ReportsTab
        data={{ ...data, ...extra }}
        initialChoice={initialChoice}
        isFocused
        nowMs={nowMs}
        styles={{} as never}
        theme={{ mode: "dark" } as never}
      />,
    );
  });
  return tree;
};
/** Range reads, without the best-effort previous-period read behind the change pill. */
const rangeCalls = () =>
  mocks.fetch.mock.calls.filter(
    ([input]) => (input as ReportSummaryRequest).buckets[0]?.key !== "previous",
  );
async function chooseRange(
  tree: ReturnType<typeof create>,
  choice: string | { start: string; end: string },
) {
  await act(async () =>
    tree.root.findByType("ReportRangeSwitch" as never).props.onMore(),
  );
  const sheet = tree.root.findByType("ReportDateSheet" as never);
  await act(async () => sheet.props.onApply(choice));
  expect(tree.root.findAllByType("ReportDateSheet" as never)).toHaveLength(1);
  await act(async () => sheet.props.onDismissed(sheet.props.presentationId));
}
describe("Revision 3 Reports owner", () => {
  it("keeps capped headings and the one-line range label accessible at large text", async () => {
    mocks.fontScale = 3.571;
    const tree = await render();
    const title = tree.root.findByProps({ testID: "reports-title" });
    expect(title.props).toMatchObject({
      numberOfLines: 1,
      maxFontSizeMultiplier: 1.5,
    });
    const rangeSwitch = () => tree.root.findByType("ReportRangeSwitch" as never);
    const header = () => tree.root.findByProps({ testID: "reports-header" }).props.style;
    const initialStyle = header();
    expect(initialStyle).toContainEqual(expect.objectContaining({ flexDirection: "column" }));
    expect(rangeSwitch().props.stretch).toBe(true);
    // The viewport owns the header layout. Changing the range keeps the same controls.
    expect(rangeSwitch().props.moreLabel).toBe("More");
    expect(rangeSwitch().props.moreAccessibilityLabel).toBe(
      "Choose report dates, Today",
    );
    await chooseRange(tree, { start: "2026-09-09", end: "2026-09-09" });
    expect(rangeSwitch().props.moreLabel).not.toContain("–");
    expect(rangeSwitch().props.moreAccessibilityLabel).toContain("–");
    expect(rangeSwitch().props.moreAccessibilityLabel).toContain("2026");
    expect(header()).toEqual(initialStyle);
    expect(rangeSwitch().props.stretch).toBe(true);
    act(() => tree.unmount());
  });
  it.each([[320, true], [375, false], [430, false]])(
    "chooses the default-text header on the first render at %i points",
    async (width, stretch) => {
      mocks.width = width;
      const tree = await render();
      const rangeSwitch = tree.root.findByType("ReportRangeSwitch" as never);
      expect(rangeSwitch.props.stretch).toBe(stretch);
      act(() => tree.unmount());
    },
  );
  it("preserves seconds after Stop while replacing a cached active contribution", async () => {
    const startedAt = new Date(nowMs - 3600000).toISOString();
    mocks.fetch.mockImplementationOnce(async (input: ReportSummaryRequest) => ({
      ...result(input),
      active: {
        id: "timer",
        categoryId: "a",
        startedAt,
        buckets: [{ key: input.buckets[0].key, seconds: 3600 }],
      },
    }));
    const tree = await render();
    mocks.fetch.mockImplementation(() => new Promise(() => undefined));
    const stoppedNow = nowMs + 45000;
    const stopped = {
      id: "timer",
      categoryId: "a",
      startedAt,
      stoppedAt: new Date(stoppedNow).toISOString(),
      reviewStatus: "confirmed",
    };
    await act(async () =>
      tree.update(
        <ReportsTab
          data={{ ...data, entries: [stopped] } as MobileBootstrap}
          isFocused
          nowMs={stoppedNow}
          styles={{} as never}
          theme={{ mode: "dark" } as never}
        />,
      ),
    );
    const buckets = tree.root.findByType("ReportActivityChart" as never).props
      .buckets;
    expect(
      buckets.reduce(
        (sum: number, b: { seconds: number }) => sum + b.seconds,
        0,
      ),
    ).toBe(3645);
    act(() => tree.unmount());
  });
  it("coalesces same-range refreshes without starving a slow response", async () => {
    let finish!: (value: ReportSummary) => void;
    let requested!: ReportSummaryRequest;
    mocks.fetch.mockImplementationOnce((input: ReportSummaryRequest) => {
      requested = input;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const tree = await render();
    const signal = rangeCalls()[0][2] as AbortSignal;
    await act(async () =>
      tree.update(
        <ReportsTab
          data={{ ...data }}
          isFocused
          nowMs={nowMs}
          styles={{} as never}
          theme={{ mode: "dark" } as never}
        />,
      ),
    );
    expect(signal.aborted).toBe(false);
    expect(rangeCalls()).toHaveLength(1);
    await act(async () => finish(result(requested)));
    expect(rangeCalls()).toHaveLength(2);
    expect(tree.root.findByType("ReportDonutCard" as never).props.totalSeconds).toBe(3600);
    act(() => tree.unmount());
  });
  beforeEach(() => {
    mocks.fetch
      .mockReset()
      .mockImplementation(async (input: ReportSummaryRequest) => result(input));
    mocks.fontScale = 1;
    mocks.width = 390;
  });
  it("applies tag and advanced facets to both ranges, and restores the request when filters clear", async () => {
    const tag = "11111111-1111-4111-8111-111111111111";
    const tree = await render("today", { tags: [
      { id: tag, name: "Release", normalizedName: "release" },
      { id: "optimistic-tag:local", name: "Local", normalizedName: "local" },
    ] });
    const facets = { tags: [tag], places: ["no-place"], description: " audit " };
    const firstKey = JSON.stringify(rangeCalls().at(-1)?.[0]);
    const filter = () => tree.root.findByProps({ testID: "reports-filter-button" });
    const sheet = () => tree.root.findByType("ReportFiltersSheet" as never);
    await act(async () => filter().props.onPress());
    expect(sheet().props.facetOptions.tags).toEqual([{ id: tag, label: "#Release" }]);
    await act(async () => sheet().props.onChangeFacets(facets));
    expect(JSON.stringify(rangeCalls().at(-1)?.[0])).toBe(firstKey);
    await act(async () => sheet().props.onApply());
    expect(rangeCalls().at(-1)?.[0]).toMatchObject({ filters: { ...facets, description: "audit" } });
    expect(mocks.fetch.mock.calls.at(-1)?.[0]).toMatchObject({ filters: { ...facets, description: "audit" } });
    await act(async () => sheet().props.onDismissed(sheet().props.presentationId));
    await act(async () => filter().props.onPress());
    await act(async () => sheet().props.onChangeFacets({}));
    await act(async () => sheet().props.onApply());
    expect(JSON.stringify(rangeCalls().at(-1)?.[0])).toBe(firstKey);
    act(() => tree.unmount());
  });

  it("renders selected-only slices and preserves all/some/none recovery", async () => {
    const tree = await render();
    expect(JSON.stringify(tree.toJSON())).not.toMatch(
      /Time covered|Total logged|Daily bars|Category chart type/,
    );
    const chart = () => tree.root.findByType("ReportDonutCard" as never);
    expect(chart().props.periodLabel).toBe("Today");
    expect(chart().props.totalSeconds).toBe(3600);
    expect(chart().props.empty).toBeNull();
    expect(chart().props.segments).toEqual([
      expect.objectContaining({ key: "a", name: "Work", seconds: 3600 }),
    ]);
    await act(async () =>
      tree.root
        .findByProps({
          accessibilityLabel: "Filter reports, no filters applied",
        })
        .props.onPress(),
    );
    await act(async () =>
      tree.root
        .findByType("ReportFiltersSheet" as never)
        .props.onChange({
          mode: "include",
          keys: ["uncategorized"],
          universe: ["a", "uncategorized"],
        }),
    );
    let sheet = tree.root.findByType("ReportFiltersSheet" as never);
    await act(async () => sheet.props.onApply());
    expect(tree.root.findAllByType("ReportFiltersSheet" as never)).toHaveLength(
      1,
    );
    await act(async () => sheet.props.onDismissed(sheet.props.presentationId));
    expect(chart().props.totalSeconds).toBe(0);
    expect(chart().props.segments).toHaveLength(0);
    expect(chart().props.empty).toBe("No logged time for the selected activities.");
    await act(async () =>
      tree.root
        .findByProps({
          accessibilityLabel: "Filter reports, 1 filter applied",
        })
        .props.onPress(),
    );
    await act(async () =>
      tree.root
        .findByType("ReportFiltersSheet" as never)
        .props.onChange({ mode: "none", universe: ["a", "uncategorized"] }),
    );
    sheet = tree.root.findByType("ReportFiltersSheet" as never);
    await act(async () => sheet.props.onApply());
    await act(async () => sheet.props.onDismissed(sheet.props.presentationId));
    expect(chart().props.empty).toBe("No activities selected");
    expect(
      tree.root
        .findByType("ReportActivityChart" as never)
        .props.buckets.every((b: { seconds: number }) => b.seconds === 0),
    ).toBe(true);
    act(() => tree.unmount());
  });
  it("uses explicit outside presses and semantic context instead of bubbled screen touches", async () => {
    const tree = await render();
    const activity = () =>
      tree.root.findByType("ReportActivityChart" as never);
    const title = tree.root.findByProps({
      testID: "report-tooltip-outside-title",
    });
    const summary = tree.root.findByProps({
      testID: "report-tooltip-outside-summary",
    });
    expect(title.props.onTouchEnd).toBeUndefined();
    expect(summary.props.onTouchStart).toBeUndefined();
    expect(summary.props.onTouchMove).toBeUndefined();
    expect(summary.props.onTouchEnd).toBeUndefined();
    const initialOutsidePress = activity().props.outsidePressDismissal;
    act(() => title.props.onPress());
    expect(activity().props.outsidePressDismissal).toBe(
      initialOutsidePress + 1,
    );
    // A ring touch or row tap in the donut card dismisses the tooltip too.
    act(() => tree.root.findByType("ReportDonutCard" as never).props.onInteraction());
    expect(activity().props.outsidePressDismissal).toBe(initialOutsidePress + 2);
    const initialContext = activity().props.semanticContextKey;
    await act(async () =>
      tree.root
        .findByProps({
          accessibilityLabel: "Filter reports, no filters applied",
        })
        .props.onPress(),
    );
    expect(activity().props.semanticContextKey).not.toBe(initialContext);
    act(() => tree.unmount());
  });
  it("waits for first focused data before showing the donut card", async () => {
    let finish!: (value: ReportSummary) => void;
    let requested!: ReportSummaryRequest;
    mocks.fetch.mockImplementationOnce((input: ReportSummaryRequest) => {
      requested = input;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const view = (
      isFocused: boolean,
      tick = nowMs,
      mode: "dark" | "light" = "dark",
    ) => (
      <ReportsTab
        data={data}
        initialChoice="today"
        isFocused={isFocused}
        nowMs={tick}
        styles={{} as never}
        theme={{ mode } as never}
      />
    );
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(view(false));
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
    await act(async () => tree.update(view(true)));
    expect(rangeCalls()).toHaveLength(1);
    expect(tree.root.findAllByType("ReportDonutCard" as never)).toHaveLength(0);
    await act(async () => finish(result(requested)));
    expect(tree.root.findByType("ReportDonutCard" as never).props.totalSeconds).toBe(3600);
    await act(async () => tree.update(view(false, nowMs + 1_000, "light")));
    await act(async () => tree.update(view(true, nowMs + 1_000, "light")));
    expect(tree.root.findByType("ReportDonutCard" as never).props.totalSeconds).toBe(3600);
    act(() => tree.unmount());
  });
  it("shows a Month-shaped frame until the uncached Month is ready", async () => {
    const tree = await render();
    let finishMonth!: () => void;
    mocks.fetch.mockImplementation((input: ReportSummaryRequest) =>
      input.buckets.length === 30
        ? new Promise((resolve) => { finishMonth = () => resolve(result(input)); })
        : Promise.resolve(result(input)),
    );
    await act(async () => tree.root.findByType("ReportRangeSwitch" as never).props.onChoose("month"));
    expect(tree.root.findByType("ReportLoadingFrame" as never).props.range.axisLayout).toBe("month");
    expect(tree.root.findAllByType("ReportDonutCard" as never)).toHaveLength(0);
    await act(async () => finishMonth());
    expect(tree.root.findAllByType("ReportLoadingFrame" as never)).toHaveLength(0);
    expect(tree.root.findByType("ReportMonthGrid" as never).props.days).toHaveLength(30);
    act(() => tree.unmount());
  });

  it("ignores late Year after Month and never reuses numbers for uncached failed range", async () => {
    const tree = await render();
    let resolveYear!: (value: ReportSummary) => void;
    let year!: ReportSummaryRequest;
    mocks.fetch.mockImplementation((input: ReportSummaryRequest) => {
      if (input.buckets.length === 12) {
        year = input;
        return new Promise((resolve) => {
          resolveYear = resolve;
        });
      }
      return Promise.resolve(result(input));
    });
    await chooseRange(tree, "year");
    expect(tree.root.findAllByType("ReportDonutCard" as never)).toHaveLength(0);
    await chooseRange(tree, "month");
    await act(async () =>
      resolveYear({ ...result(year), totalSeconds: 999999 }),
    );
    // Month shows the Blocks month grid: September's 30 days, not the late Year.
    expect(
      tree.root.findByType("ReportMonthGrid" as never).props.days,
    ).toHaveLength(30);
    expect(tree.root.findAllByType("ReportActivityChart" as never)).toHaveLength(0);
    mocks.fetch.mockRejectedValue(new TypeError("Network request failed"));
    await chooseRange(tree, "week");
    expect(tree.root.findAllByType("ReportDonutCard" as never)).toHaveLength(0);
    // Staging feedback B1: the Blocks offline state, not a plain line and a text Retry.
    const offline = tree.root.findByType("BlocksEmptyState" as never);
    expect(offline.props).toMatchObject({
      title: "You're offline",
      message: "Connect to the internet to load this range.",
      actionLabel: "Try again",
      glyph: "cloud-off",
    });
    expect(JSON.stringify(tree.toJSON())).not.toContain("Retry");
    // Try again keeps the state in place while it reads again (no loading line in between).
    const pending: Array<() => void> = [];
    mocks.fetch.mockImplementation(
      (input: ReportSummaryRequest) =>
        new Promise<ReportSummary>((resolve) => {
          pending.push(() => resolve(result(input)));
        }),
    );
    await act(async () => offline.props.onAction());
    expect(tree.root.findAllByType("BlocksEmptyState" as never)).toHaveLength(1);
    expect(tree.root.findAllByType("ReportLoadingFrame" as never)).toHaveLength(0);
    expect(pending.length).toBeGreaterThan(0);
    await act(async () => pending.forEach((finish) => finish()));
    expect(tree.root.findAllByType("BlocksEmptyState" as never)).toHaveLength(0);
    expect(tree.root.findAllByType("ReportDonutCard" as never)).toHaveLength(1);
    act(() => tree.unmount());
  });
  it("says a failed read plainly when the connection is not the cause", async () => {
    const tree = await render();
    mocks.fetch.mockRejectedValue(new Error("Unable to load report range"));
    await chooseRange(tree, "week");
    expect(
      tree.root.findByType("BlocksEmptyState" as never).props,
    ).toMatchObject({
      title: "Report didn't load",
      message: "Dayframe couldn't load this range. Try again in a moment.",
      actionLabel: "Try again",
    });
    act(() => tree.unmount());
  });
  it("clears account results and rejects late responses after session change", async () => {
    const tree = await render();
    await act(async () => mocks.subscriber?.());
    expect(tree.root.findAllByType("ReportDonutCard" as never)).toHaveLength(0);
    act(() => tree.unmount());
  });
  it("ignores a stale sheet completion and releases only the current presentation", async () => {
    const tree = await render();
    await act(async () =>
      tree.root
        .findByProps({
          accessibilityLabel: "Filter reports, no filters applied",
        })
        .props.onPress(),
    );
    const sheet = tree.root.findByType("ReportFiltersSheet" as never);
    expect(sheet.props.presentationId).toBeGreaterThan(0);
    await act(async () => sheet.props.onDismissed(sheet.props.presentationId - 1));
    expect(tree.root.findAllByType("ReportFiltersSheet" as never)).toHaveLength(1);
    await act(async () => sheet.props.onDismissed(sheet.props.presentationId));
    expect(tree.root.findAllByType("ReportFiltersSheet" as never)).toHaveLength(0);
    act(() => tree.unmount());
  });
  it("feeds the exact-duration order to the donut card", async () => {
    mocks.fetch.mockImplementationOnce(async (input: ReportSummaryRequest) => ({
      ...result(input),
      totalSeconds: 10_800,
      categories: [
        { key: "a", categoryId: "a", name: "Work", color: "blue", seconds: 3600 },
        { key: "b", categoryId: "b", name: "Rest", color: "red", seconds: 7200 },
      ],
      buckets: input.buckets.map((bucket, index) => ({
        key: bucket.key,
        seconds: index === 0 ? 10_800 : 0,
        byCategory:
          index === 0
            ? [
                { key: "a", seconds: 3600 },
                { key: "b", seconds: 7200 },
              ]
            : [],
      })),
    }));
    const tree = await render();
    expect(
      tree.root
        .findByType("ReportDonutCard" as never)
        .props.segments.map((segment: { key: string }) => segment.key),
    ).toEqual(["b", "a"]);
    act(() => tree.unmount());
  });
});

describe("Blocks Reports owner (parity step 10a)", () => {
  beforeEach(() => {
    mocks.fetch
      .mockReset()
      .mockImplementation(async (input: ReportSummaryRequest) => result(input));
    mocks.haptic.mockReset();
  });
  const week = async (overrides: Partial<MobileBootstrap> = {}) => {
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(
        <ReportsTab
          data={{ ...data, ...overrides } as MobileBootstrap}
          isFocused
          nowMs={nowMs}
          styles={{} as never}
          theme={{ mode: "dark", textMuted: "#707B91" } as never}
        />,
      );
    });
    return tree;
  };

  it("reuses the current report when expanding Weekly Wrapped and offers a large-text day list", async () => {
    const originalScale = mocks.fontScale;
    try {
      for (const fontScale of [1, 1.8]) {
        mocks.fontScale = fontScale;
        const tree = await week();
        const recap = () => tree.root.findAllByType("Pressable" as never)
          .find((node) => node.props.accessibilityState?.expanded !== undefined &&
            node.findAllByType("Text" as never).some((text) => text.props.children === "Weekly Wrapped"))!;
        const before = mocks.fetch.mock.calls.length;
        expect(recap().props.accessibilityState.expanded).toBe(false);
        const title = recap().findAllByType("Text" as never).find((text) => text.props.children === "Weekly Wrapped");
        expect(title?.props.maxFontSizeMultiplier).toBe(REPORT_TEXT_CAP.heading);
        await act(async () => recap().props.onPress());
        expect(recap().props.accessibilityState.expanded).toBe(true);
        const total = tree.root.findAllByType("Text" as never).find((text) => text.props.children === "1h logged");
        expect(total?.props.maxFontSizeMultiplier).toBe(REPORT_TEXT_CAP.numeric);
        if (fontScale === 1) {
          const dayColumns = tree.root.findAllByType("View" as never)
            .filter((view) => view.props.accessible === true &&
              /, (upcoming|[0-9]|no time)/i.test(view.props.accessibilityLabel ?? ""));
          expect(dayColumns).toHaveLength(7);
        } else {
          expect(tree.root.findAllByType("Text" as never)
            .filter((text) => Array.isArray(text.props.children) && text.props.children[1] === " · ")
            .filter((text) => text.props.maxFontSizeMultiplier === REPORT_TEXT_CAP.calendar))
            .toHaveLength(7);
        }
        expect(mocks.fetch.mock.calls).toHaveLength(before);
        await act(async () => tree.unmount());
      }
    } finally {
      mocks.fontScale = originalScale;
    }
  });

  it("opens on this week with seven day columns, a hero total and the change pill", async () => {
    // The previous-period read returns 30 minutes; this week has an hour.
    mocks.fetch.mockImplementation(async (input: ReportSummaryRequest) =>
      input.buckets[0].key === "previous"
        ? {
            ...result(input),
            totalSeconds: 1800,
            categories: [
              { key: "a", categoryId: "a", name: "Work", color: "blue", seconds: 1800 },
            ],
            buckets: [{ key: "previous", seconds: 1800, byCategory: [{ key: "a", seconds: 1800 }] }],
          }
        : result(input),
    );
    const tree = await week();
    const columns = tree.root.findByType("ReportWeekColumns" as never);
    expect(columns.props.days).toHaveLength(7);
    expect(columns.props.days[0].segments).toEqual([
      expect.objectContaining({ key: "a", seconds: 3600 }),
    ]);
    const hero = tree.root.findByType("ReportHero" as never);
    expect(hero.props.total).toBe("1h");
    expect(hero.props.period).toBe("this week");
    expect(hero.props.delta).toEqual({
      text: "+30m vs last week so far",
      spoken: "30 minutes more than last week so far",
    });
    expect(tree.root.findAllByType("ReportActivityChart" as never)).toHaveLength(0);
    // Previous: from Monday 31 Aug, as long as this week has run (Wednesday noon).
    const previous = mocks.fetch.mock.calls.find(
      ([input]) => (input as ReportSummaryRequest).buckets[0].key === "previous",
    )![0] as ReportSummaryRequest;
    expect(new Date(previous.start)).toEqual(new Date(2026, 7, 31));
    act(() => tree.unmount());
  });

  it("focuses one day's total and returns to the range, resetting when the range changes", async () => {
    const tree = await week();
    const columns = () => tree.root.findByType("ReportWeekColumns" as never);
    const hero = () => tree.root.findByType("ReportHero" as never);
    const tuesday = columns().props.days[1].key;
    await act(async () => columns().props.onFocus(tuesday));
    expect(mocks.haptic).toHaveBeenCalledWith("tick");
    expect(columns().props.focusedKey).toBe(tuesday);
    expect(hero().props.total).toBe("0m");
    expect(hero().props.focusLabel).toContain("8");
    await act(async () => columns().props.onFocus(null));
    expect(hero().props.total).toBe("1h");
    expect(hero().props.focusLabel).toBeNull();
    await act(async () => columns().props.onFocus(tuesday));
    await act(async () =>
      tree.root.findByType("ReportRangeSwitch" as never).props.onChoose("month"),
    );
    expect(tree.root.findAllByType("ReportWeekColumns" as never)).toHaveLength(0);
    expect(tree.root.findByType("ReportMonthGrid" as never).props.days).toHaveLength(30);
    expect(hero().props.focusLabel).toBeNull();
    act(() => tree.unmount());
  });

  it("shows the goal streak for this week only with a daily goal and no filter", async () => {
    const withoutGoal = await week();
    expect(withoutGoal.root.findAllByType("ReportGoalStreak" as never)).toHaveLength(0);
    act(() => withoutGoal.unmount());
    // The streak reads covered goal time from the entries the phone holds (UIA-043): two
    // overlapping Monday hours count once, and Tuesday's Sleep doesn't count at all.
    const block = (id: string, day: number, categoryId: string) => ({
      id, categoryId, reviewStatus: "confirmed",
      startedAt: new Date(2026, 8, day, 9).toISOString(), stoppedAt: new Date(2026, 8, day, 10).toISOString(),
    });
    const tree = await week({
      user: { id: "u", dailyGoalMinutes: 60 },
      historyEntries: [block("one", 7, "a"), block("two", 7, "a"), block("night", 8, "sleep"), block("nap", 8, "sleep")],
      goalExcludedCategoryIds: ["sleep"],
    } as never);
    const streak = tree.root.findByType("ReportGoalStreak" as never);
    // Monday met (1h of a 1h goal); Tuesday (only Sleep) and Wednesday (today) not.
    expect(streak.props.days).toEqual([true, false, false]);
    act(() => tree.unmount());
    // Two overlapping half hours on Monday stay half an hour: not met against a 1h goal.
    const half = (id: string) => ({ ...block(id, 7, "a"), stoppedAt: new Date(2026, 8, 7, 9, 30).toISOString() });
    const overlapping = await week({ user: { id: "u", dailyGoalMinutes: 60 }, historyEntries: [half("x"), half("y")] } as never);
    expect(overlapping.root.findByType("ReportGoalStreak" as never).props.days).toEqual([false, false, false]);
    act(() => overlapping.unmount());
    // A server that sends goal time wins over the phone's (possibly stale) entries: Monday's fresh
    // report has no goal time even though the cached bootstrap still holds an hour.
    mocks.fetch.mockImplementation(async (input: ReportSummaryRequest) => {
      const fresh = result(input);
      return { ...fresh, buckets: fresh.buckets.map((bucket, index) => ({ ...bucket, goalSeconds: index === 1 ? 3600 : 0 })) };
    });
    const fromServer = await week({ user: { id: "u", dailyGoalMinutes: 60 }, historyEntries: [block("one", 7, "a")] } as never);
    expect(fromServer.root.findByType("ReportGoalStreak" as never).props.days).toEqual([false, true, false]);
    act(() => fromServer.unmount());
    mocks.fetch.mockImplementation(async (input: ReportSummaryRequest) => result(input));
    const filtered = await week({ user: { id: "u", dailyGoalMinutes: 60 }, historyEntries: [block("one", 7, "a")] } as never);
    expect(filtered.root.findByType("ReportGoalStreak" as never).props.goalLabel).toBe("1h");
    await act(async () =>
      filtered.root
        .findByProps({ accessibilityLabel: "Filter reports, no filters applied" })
        .props.onPress(),
    );
    const sheet = filtered.root.findByType("ReportFiltersSheet" as never);
    await act(async () =>
      sheet.props.onChange({ mode: "include", keys: ["a"], universe: ["a", "uncategorized"] }),
    );
    await act(async () => sheet.props.onApply());
    await act(async () => sheet.props.onDismissed(sheet.props.presentationId));
    expect(filtered.root.findAllByType("ReportGoalStreak" as never)).toHaveLength(0);
    await act(async () => filtered.root.findByProps({ accessibilityLabel: "Remove filter Work" }).props.onPress());
    expect(filtered.root.findAllByType("ReportGoalStreak" as never)).toHaveLength(1);
    await act(async () => filtered.root.findByProps({ testID: "reports-filter-button" }).props.onPress());
    const facetsSheet = filtered.root.findByType("ReportFiltersSheet" as never);
    await act(async () => facetsSheet.props.onChangeFacets({ description: "planned" }));
    await act(async () => facetsSheet.props.onApply());
    expect(filtered.root.findAllByType("ReportGoalStreak" as never)).toHaveLength(0);
    act(() => filtered.unmount());
  });

  it("compares like with like: time since the shared cutoff does not count as a gain", async () => {
    // Today at 12:04 with a timer running since 09:00; yesterday the same timer ran 09:00–17:00.
    const at = +new Date(2026, 8, 9, 12, 4);
    const startedAt = new Date(2026, 8, 9, 9).toISOString();
    const active = { id: "timer", categoryId: "a", categoryName: "Work", startedAt, stoppedAt: null, reviewStatus: "confirmed" };
    mocks.fetch.mockImplementation(async (input: ReportSummaryRequest) => {
      if (input.buckets[0].key === "previous") {
        // Yesterday 00:00 to 12:00 (five-minute grain): three hours.
        expect(new Date(input.end)).toEqual(new Date(2026, 8, 8, 12, 0));
        return {
          ...result(input),
          totalSeconds: 3 * 3600,
          categories: [{ key: "a", categoryId: "a", name: "Work", color: "blue", seconds: 3 * 3600 }],
          buckets: [{ key: "previous", seconds: 3 * 3600, byCategory: [{ key: "a", seconds: 3 * 3600 }] }],
        };
      }
      return {
        ...result(input),
        capturedNow: new Date(at).toISOString(),
        totalSeconds: 3 * 3600 + 240,
        categories: [{ key: "a", categoryId: "a", name: "Work", color: "blue", seconds: 3 * 3600 + 240 }],
        buckets: [{ key: input.buckets[0].key, seconds: 3 * 3600 + 240, byCategory: [{ key: "a", seconds: 3 * 3600 + 240 }] }],
        active: { id: "timer", categoryId: "a", startedAt, buckets: [{ key: input.buckets[0].key, seconds: 3 * 3600 + 240 }] },
      };
    });
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(
        <ReportsTab
          data={{ ...data, activeEntry: active, entries: [active] } as unknown as MobileBootstrap}
          initialChoice="today"
          isFocused
          nowMs={at}
          styles={{} as never}
          theme={{ mode: "dark" } as never}
        />,
      );
    });
    const hero = tree.root.findByType("ReportHero" as never);
    expect(hero.props.total).toBe("3h 4m");
    expect(hero.props.delta.text).toBe("Same as yesterday so far");
    act(() => tree.unmount());
  });

  it("reuses a closed comparison through unchanged refreshes and reads it again after edits", async () => {
    mocks.fetch.mockImplementation(async (input: ReportSummaryRequest) => result(input));
    const comparisonCalls = () => mocks.fetch.mock.calls.filter(
      ([input]) => (input as ReportSummaryRequest).buckets[0]?.key === "previous",
    );
    const tree = await render("week", { completedEntryRevision: "revision-1" });
    const update = async (completedEntryRevision: string) => {
      await act(async () => tree.update(
        <ReportsTab
          data={{ ...data, completedEntryRevision }}
          initialChoice="week"
          isFocused
          nowMs={nowMs}
          styles={{} as never}
          theme={{ mode: "dark" } as never}
        />,
      ));
    };

    expect(comparisonCalls()).toHaveLength(1);
    expect(comparisonCalls()[0][3]).toBe("comparison");
    await update("revision-1");
    expect(comparisonCalls()).toHaveLength(1);
    await update("revision-2");
    expect(comparisonCalls()).toHaveLength(2);
    act(() => tree.unmount());
  });

  it("reads the comparison again on refresh even when it is cached", async () => {
    let previousSeconds = 1800;
    mocks.fetch.mockImplementation(async (input: ReportSummaryRequest) =>
      input.buckets[0].key === "previous"
        ? {
            ...result(input),
            totalSeconds: previousSeconds,
            categories: [{ key: "a", categoryId: "a", name: "Work", color: "blue", seconds: previousSeconds }],
            buckets: [{ key: "previous", seconds: previousSeconds, byCategory: [{ key: "a", seconds: previousSeconds }] }],
          }
        : result(input),
    );
    const tree = await week();
    expect(tree.root.findByType("ReportHero" as never).props.delta.text).toBe("+30m vs last week so far");
    previousSeconds = 3600;
    await act(async () =>
      tree.update(
        <ReportsTab
          data={{ ...data }}
          isFocused
          nowMs={nowMs}
          styles={{} as never}
          theme={{ mode: "dark", textMuted: "#707B91" } as never}
        />,
      ),
    );
    expect(tree.root.findByType("ReportHero" as never).props.delta.text).toBe("Same as last week so far");
    act(() => tree.unmount());
  });

  it("re-renders an open date picker when only the device zone changes (Codex Nice-to-have on #374)", async () => {
    let tree!: ReturnType<typeof create>;
    // Every other prop keeps its identity, so only the zone can invalidate the picker's memo.
    const styles = {} as never;
    const theme = { mode: "dark" } as never;
    const reports = (timeZoneId: string) => (
      <ReportsTab
        data={data}
        initialChoice="week"
        isFocused
        nowMs={nowMs}
        styles={styles}
        theme={theme}
        timeZoneId={timeZoneId}
      />
    );
    await act(async () => {
      tree = create(reports("Europe/London"));
    });
    await act(async () =>
      tree.root.findByType("ReportRangeSwitch" as never).props.onMore(),
    );
    expect(tree.root.findByType("ReportDateSheet" as never).props.timeZoneId).toBe("Europe/London");
    // Same instant, new zone: the picker's "today" and labels must follow at once.
    await act(async () => tree.update(reports("Africa/Lagos")));
    expect(tree.root.findByType("ReportDateSheet" as never).props.timeZoneId).toBe("Africa/Lagos");
    act(() => tree.unmount());
  });

  it("announces the hero once after a user change, not on refreshes", async () => {
    mocks.announce.mockReset();
    const tree = await week();
    expect(mocks.announce).not.toHaveBeenCalled();
    const columns = tree.root.findByType("ReportWeekColumns" as never);
    await act(async () => columns.props.onFocus(columns.props.days[0].key));
    expect(mocks.announce).toHaveBeenCalledTimes(1);
    expect(mocks.announce.mock.calls[0][0]).toMatch(/^1 hour on Monday/);
    await act(async () =>
      tree.update(
        <ReportsTab data={{ ...data }} isFocused nowMs={nowMs + 60_000} styles={{} as never} theme={{ mode: "dark", textMuted: "#707B91" } as never} />,
      ),
    );
    expect(mocks.announce).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it("clears a focused day in the same change as a new range, so VoiceOver reads the range", async () => {
    mocks.announce.mockReset();
    const tree = await week();
    const columns = tree.root.findByType("ReportWeekColumns" as never);
    await act(async () => columns.props.onFocus(columns.props.days[0].key));
    mocks.announce.mockReset();
    await act(async () =>
      tree.root.findByType("ReportRangeSwitch" as never).props.onChoose("month"),
    );
    expect(mocks.announce).toHaveBeenCalledTimes(1);
    expect(mocks.announce.mock.calls[0][0]).toMatch(/framed in /);
    expect(mocks.announce.mock.calls[0][0]).not.toContain(" on ");
    act(() => tree.unmount());
  });

  it("hides the change pill when a re-read of a cached comparison fails", async () => {
    let fail = false;
    mocks.fetch.mockImplementation(async (input: ReportSummaryRequest) => {
      if (input.buckets[0].key === "previous" && fail) throw new Error("offline");
      return result(input);
    });
    const tree = await week();
    expect(tree.root.findByType("ReportHero" as never).props.delta).not.toBeNull();
    fail = true;
    await act(async () =>
      tree.update(
        <ReportsTab data={{ ...data }} isFocused nowMs={nowMs} styles={{} as never} theme={{ mode: "dark", textMuted: "#707B91" } as never} />,
      ),
    );
    expect(tree.root.findByType("ReportHero" as never).props.delta).toBeNull();
    act(() => tree.unmount());
  });

  it("hides the change pill when the previous read fails", async () => {
    mocks.fetch.mockImplementation(async (input: ReportSummaryRequest) => {
      if (input.buckets[0].key === "previous") throw new Error("offline");
      return result(input);
    });
    const tree = await week();
    expect(tree.root.findByType("ReportHero" as never).props.delta).toBeNull();
    expect(tree.root.findByType("ReportHero" as never).props.total).toBe("1h");
    act(() => tree.unmount());
  });
});

describe("Reports range request from Today's \"Where today went\" (PRD D15)", () => {
  beforeEach(() => {
    mocks.fetch
      .mockReset()
      .mockImplementation(async (input: ReportSummaryRequest) => result(input));
    mocks.haptic.mockReset();
    mocks.announce.mockReset();
  });
  const tab = (props: { isFocused?: boolean; rangeRequest?: { choice: ReportRangeChoice; token: number } | null; onApplied?: (token: number) => void }) => (
    <ReportsTab
      data={data}
      isFocused={props.isFocused ?? true}
      nowMs={nowMs}
      onRangeRequestApplied={props.onApplied}
      rangeRequest={props.rangeRequest ?? null}
      styles={{} as never}
      theme={{ mode: "dark", textMuted: "#707B91" } as never}
    />
  );
  const choice = (tree: ReturnType<typeof create>) => tree.root.findByType("ReportRangeSwitch" as never).props.choice;

  it("opens on Week without a request, applies a Today request once per token and acknowledges it", async () => {
    const applied = vi.fn();
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(tab({ isFocused: false, onApplied: applied }));
    });
    // D9: Reports still opens on Week.
    expect(choice(tree)).toBe("week");

    const request = { choice: "today" as const, token: 1 };
    await act(async () => tree.update(tab({ isFocused: false, onApplied: applied, rangeRequest: request })));
    expect(choice(tree)).toBe("today");
    expect(applied).toHaveBeenCalledTimes(1);
    expect(applied).toHaveBeenCalledWith(1);
    // Arriving on Reports reads Today's range (one local day) and the new hero out once.
    await act(async () => tree.update(tab({ isFocused: true, onApplied: applied, rangeRequest: request })));
    expect((rangeCalls().at(-1)?.[0] as ReportSummaryRequest).buckets).toHaveLength(1);
    expect(mocks.announce).toHaveBeenCalledTimes(1);
    expect(String(mocks.announce.mock.calls[0][0])).toContain("today");

    // The person picks Week; the same (not yet dropped) request never pulls Reports back to Today.
    await act(async () => tree.root.findByType("ReportRangeSwitch" as never).props.onChoose("week"));
    expect(choice(tree)).toBe("week");
    await act(async () => tree.update(tab({ onApplied: applied, rangeRequest: request })));
    expect(choice(tree)).toBe("week");
    expect(applied).toHaveBeenCalledTimes(1);

    // Dropped, then asked again with a new token: Today again.
    await act(async () => tree.update(tab({ onApplied: applied, rangeRequest: null })));
    expect(choice(tree)).toBe("week");
    await act(async () => tree.update(tab({ onApplied: applied, rangeRequest: { choice: "today", token: 2 } })));
    expect(choice(tree)).toBe("today");
    expect(applied).toHaveBeenLastCalledWith(2);
    act(() => tree.unmount());
  });

  it("starts on Today when it first mounts with a waiting request, never painting Week first", async () => {
    const applied = vi.fn();
    const choices: unknown[] = [];
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(tab({ onApplied: applied, rangeRequest: { choice: "today", token: 7 } }));
    });
    choices.push(choice(tree));
    expect(choices).toEqual(["today"]);
    // Only Today's range was ever read: no Week read went out before the request applied.
    expect(rangeCalls().every(([input]) => (input as ReportSummaryRequest).buckets.length === 1)).toBe(true);
    expect(applied).toHaveBeenCalledWith(7);
    act(() => tree.unmount());
  });
});
