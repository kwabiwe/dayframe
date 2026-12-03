import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AccessibilityInfo,
  AppState,
  Pressable,
  StyleSheet,
  Text,
  View,
  findNodeHandle,
  useWindowDimensions,
} from "react-native";
import { CalendarGlyph } from "@/components/calendar/DatePickerCalendar";
import { compactDuration } from "../today/todayBlocksLayout";
import { playHaptic } from "@/lib/haptics";
import { MOBILE_DISPLAY_FONT, mobileTextProps } from "../../lib/mobileTypography";
import { dashboardPresentationLayout } from "../../lib/dashboardPresentationLayout";
import {
  formatReportDelta,
  previousReportWindow,
  reportHeroPeriod,
  reportHeroSpokenLabel,
  weekGoalDays,
} from "../../lib/reportsBlocks";
import { REPORT_TEXT_CAP, reportCompactNumericColumns } from "@/lib/reportsTypography";
import { DAYFRAME_APP_ICONS, DAYFRAME_BLOCKS, paletteColorFor, placeDisplayName, type ReportSummary } from "@dayframe/shared";
import { BlocksEmptyState } from "@/components/blocks/BlocksEmptyState";
import { mobileFailureKind } from "@/lib/friendlyError";
import type { MobileBootstrap } from "@/lib/api";
import { type MobileReportFacets, createReportFacetMatcher, reportFacetChips, reportRequestWithFacets } from "../../lib/reportsFacets";
import { DayframeIcon } from "@/components/icons/DayframeIcon";
import type { MobileStyles, MobileTheme } from "@/lib/mobileTheme";
import { useResolvedReduceMotionPreference } from "@/lib/motion";
import {
  buildReportsPresentation,
  reportGoalSeconds,
  reportTrackedSeconds,
  spokenReportDuration,
} from "@/lib/reportsPresentation";
import {
  buildReportRange,
  formatLocalDateKey,
  type ReportRangeChoice,
} from "@/lib/reportsRanges";
import {
  reportSelectionIncludes,
  applyReportFilterDraft,
  openReportFilterDraft,
  refreshReportFilterDraft,
  normalizeReportSelection,
  type ReportCategorySelection,
  type ReportFilterDraft,
} from "@/lib/reportsSelection";
import { fetchReportSummary, ReportRangeCache } from "@/lib/reportsClient";
import { subscribeAuthenticatedSession } from "@/lib/secure-session";
import { ReportActivityChart } from "./ReportActivityChart";
import { WeeklyWrapped } from "./WeeklyWrapped";
import { ReportDonutCard } from "./ReportsDonut";
import { ReportGettingAround, ReportNotLogged } from "./ReportGettingAround";
import { ReportDateSheet, ReportFiltersSheet } from "./ReportSheets";
import {
  ReportGoalStreak,
  ReportHero,
  ReportLoadingFrame,
  ReportMonthGrid,
  ReportRangeSwitch,
  ReportWeekColumns,
  type ReportDayStack,
} from "./ReportsBlocks";
import { ReportsSheetPortalContext } from "./ReportsSheetPortal";
import { useReportTextMeasure } from "./ReportTextMeasure";
import { formatLocaleDate } from "../../lib/localeDateFormat";

type FilterPresentation = {
  id: number;
  draft: ReportFilterDraft;
  facets: MobileReportFacets;
};

type DatePresentation = {
  id: number;
  initial: ReportRangeChoice;
};

/**
 * A range another tab asks Reports to show (Today's "Where today went" opens Reports on Today,
 * PRD D15). In memory only; the token makes each request apply once, and Reports acknowledges it
 * so the Dashboard can drop it. Reports still opens on Week otherwise (D9).
 */
export type ReportsRangeRequest = { choice: ReportRangeChoice; token: number };

function ReportsTabView({
  data,
  initialChoice = "week",
  isFocused,
  onRangeRequestApplied,
  onScrubbingChange,
  nowMs,
  rangeRequest = null,
  styles,
  theme,
  timeZoneId,
}: {
  data: MobileBootstrap;
  /** Week, as in the prototype; tests start other ranges directly. */
  initialChoice?: ReportRangeChoice;
  isFocused: boolean;
  /** Reports applied `rangeRequest` (its token): the Dashboard drops the request. */
  onRangeRequestApplied?: (token: number) => void;
  /** The donut is being scrubbed: the screen's scroll view turns scrolling off meanwhile. */
  onScrubbingChange?: (scrubbing: boolean) => void;
  nowMs: number;
  /** A range asked for from another tab (Today's "Where today went"); applied once per token. */
  rangeRequest?: ReportsRangeRequest | null;
  styles: MobileStyles;
  theme: MobileTheme;
  /** The device zone: a change rebuilds the range and its labels, keeping selections and caches. */
  timeZoneId?: string;
}) {
  const [choice, setChoice] = useState<ReportRangeChoice>(initialChoice);
  const sheetPortal = useContext(ReportsSheetPortalContext);
  const onSheetPortalChange = sheetPortal?.present;
  const [selection, setSelection] = useState<ReportCategorySelection>({
    mode: "all",
  });
  const [facets, setFacets] = useState<MobileReportFacets>({});
  const [filterPresentation, setFilterPresentation] =
    useState<FilterPresentation | null>(null);
  const [datePresentation, setDatePresentation] =
    useState<DatePresentation | null>(null);
  const [foreground, setForeground] = useState(
    AppState.currentState === "active",
  );
  const [loaded, setLoaded] = useState<{
    key: string;
    summary: ReportSummary;
  } | null>(null);
  // The range whose last read failed, and whether it failed for want of a connection. It stays
  // through a retry (no loading line in between) and clears when a read lands.
  const [failure, setFailure] = useState<{ key: string; offline: boolean } | null>(null);
  const [previousLoaded, setPreviousLoaded] = useState<{
    key: string;
    summary: ReportSummary;
  } | null>(null);
  const previousRead = useRef<{ key: string; revision: string; reload: number } | null>(null);
  const [focusedDayKey, setFocusedDayKey] = useState<string | null>(null);
  const [previousFailedKey, setPreviousFailedKey] = useState<string | null>(null);
  const blocksAnimated = useRef(false);
  // A user change (range, focus, filter) is read out once its hero is ready; VoiceOver focus stays
  // on the control, and iOS has no live regions.
  const announceHero = useRef(false);
  // A range request is applied during render (React's state-from-props pattern), so Reports never
  // paints Week before Today; the token makes it apply once.
  const [appliedRangeToken, setAppliedRangeToken] = useState<number | null>(null);
  if (rangeRequest && rangeRequest.token !== appliedRangeToken) {
    setAppliedRangeToken(rangeRequest.token);
    setChoice(rangeRequest.choice);
    setFocusedDayKey(null);
  }
  useEffect(() => {
    if (!rangeRequest || rangeRequest.token !== appliedRangeToken) return;
    // Read the new hero out once, as for a range chosen in Reports.
    announceHero.current = true;
    onRangeRequestApplied?.(rangeRequest.token);
  }, [appliedRangeToken, onRangeRequestApplied, rangeRequest]);
  const [reload, setReload] = useState(0);
  const [tooltipOutsidePress, setTooltipOutsidePress] = useState(0);
  const [contentWidth, setContentWidth] = useState(256);
  const refreshRequest = useRef<(() => void) | null>(null);
  const refreshInput = useRef({ data, reload });
  const cache = useRef(new ReportRangeCache());
  const generation = useRef(0);
  const presentationSequence = useRef(0);
  const activeFilterPresentation = useRef(filterPresentation);
  const activeDatePresentation = useRef(datePresentation);
  const reportsOwnerActive = useRef(isFocused && foreground);
  const filterRef = useRef<View>(null);
  const calendarRef = useRef<View>(null);
  const { fontScale, width } = useWindowDimensions();
  const split = dashboardPresentationLayout(width, fontScale).split;
  const stackedHeader = !split && (fontScale > 1 || width < 375);
  const { reduceMotion, resolved } = useResolvedReduceMotionPreference();
  const focusedNow = useRef(nowMs);
  activeFilterPresentation.current = filterPresentation;
  activeDatePresentation.current = datePresentation;
  reportsOwnerActive.current = isFocused && foreground;
  const day = formatLocalDateKey(new Date(nowMs));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const range = useMemo(() => buildReportRange(choice, nowMs), [choice, day, timeZoneId]);
  const request = useMemo(() => reportRequestWithFacets(range.request, facets), [range, facets]);
  const requestKey = JSON.stringify(request);
  const matchesFacets = useMemo(() => request.filters
    ? createReportFacetMatcher(request.filters, data.tags ?? []) : undefined, [request.filters, data.tags]);
  // The same stretch of the previous period, for the hero's change pill (none for custom ranges).
  const previous = useMemo(
    () => previousReportWindow(choice, range, nowMs),
    // The window moves in five-minute steps, so its key changes rarely.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [choice, range, Math.floor(nowMs / 300_000)],
  );
  const previousRequest = useMemo(() => previous ? reportRequestWithFacets(previous.request, facets) : null, [previous, facets]);
  const previousKey = previousRequest ? JSON.stringify(previousRequest) : null;
  const summary =
    loaded?.key === requestKey ? loaded.summary : cache.current.get(requestKey);
  // A cached running contribution can still need replacement after an optimistic Stop.
  // Keep its exact clock until the aggregate catches up, not just while activeEntry exists.
  if (isFocused && foreground)
    focusedNow.current =
      data.activeEntry || summary?.active
        ? nowMs
        : Math.floor(nowMs / 60_000) * 60_000;
  const reportNow = focusedNow.current;
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      const active = state === "active";
      setForeground(active);
      if (!active) {
        activeFilterPresentation.current = null;
        activeDatePresentation.current = null;
        setFilterPresentation(null);
        setDatePresentation(null);
      }
    });
    return () => subscription.remove();
  }, []);
  useEffect(
    () =>
      subscribeAuthenticatedSession(() => {
        generation.current++;
        cache.current.clear();
        activeFilterPresentation.current = null;
        activeDatePresentation.current = null;
        setLoaded(null);
        setPreviousLoaded(null);
        previousRead.current = null;
        setFailure(null);
        setFocusedDayKey(null);
        setSelection({ mode: "all" });
        setFacets({});
        setFilterPresentation(null);
        setDatePresentation(null);
      }),
    [],
  );
  useEffect(() => {
    if (!isFocused || !foreground) return;
    const current = ++generation.current;
    const controller = new AbortController();
    let running = false;
    let queued = false;
    const load = async () => {
      if (controller.signal.aborted || current !== generation.current) return;
      if (running) {
        queued = true;
        return;
      }
      running = true;
      try {
        const result = await fetchReportSummary(
          request,
          { userId: data.user.id, workspaceId: data.workspace.id },
          controller.signal,
        );
        if (!controller.signal.aborted && current === generation.current) {
          cache.current.put(requestKey, result);
          setLoaded({ key: requestKey, summary: result });
          setFailure(null);
        }
      } catch (error) {
        if (!controller.signal.aborted && current === generation.current)
          setFailure({ key: requestKey, offline: mobileFailureKind(error) === "offline" });
      } finally {
        running = false;
        if (queued) {
          queued = false;
          void load();
        }
      }
    };
    // Coalesce bootstrap refreshes instead of repeatedly aborting a slow, valid
    // same-range read. Range/account/focus changes still invalidate immediately.
    refreshInput.current = { data, reload };
    refreshRequest.current = () => {
      void load();
    };
    void load();
    return () => {
      controller.abort();
      generation.current++;
      refreshRequest.current = null;
    };
  }, [requestKey, data.user.id, data.workspace.id, isFocused, foreground]);
  useEffect(() => {
    if (
      refreshInput.current.data !== data ||
      refreshInput.current.reload !== reload
    ) {
      refreshInput.current = { data, reload };
      refreshRequest.current?.();
    }
  }, [data, reload]);
  useEffect(() => {
    if (!isFocused || !foreground || !previousRequest || !previousKey) return;
    const cached = cache.current.get(previousKey);
    const revision = data.completedEntryRevision === undefined ? null :
      JSON.stringify([data.workspace.id, data.user.id, data.completedEntryRevision]);
    const rangeEnd = Date.parse(previousRequest.end);
    const currentTimerIsOutsideWindow = !data.activeEntry || Date.parse(data.activeEntry.startedAt) >= rangeEnd;
    const successfulRead = previousRead.current;
    // A closed period containing only completed blocks is stable until a completed block changes.
    if (cached && revision !== null && successfulRead?.key === previousKey &&
        successfulRead.revision === revision && successfulRead.reload === reload &&
        rangeEnd <= Date.parse(cached.capturedNow) && !cached.active && !cached.runningEntryId &&
        currentTimerIsOutsideWindow) return;

    if (cached) setPreviousLoaded({ key: previousKey, summary: cached });
    const current = generation.current;
    const controller = new AbortController();
    // Best effort: a failed comparison read only hides the pill.
    fetchReportSummary(
      previousRequest,
      { userId: data.user.id, workspaceId: data.workspace.id },
      controller.signal,
      "comparison",
    )
      .then((result) => {
        if (controller.signal.aborted || current !== generation.current) return;
        cache.current.put(previousKey, result);
        previousRead.current = revision === null ? null : { key: previousKey, revision, reload };
        setPreviousLoaded({ key: previousKey, summary: result });
        setPreviousFailedKey(null);
      })
      .catch(() => {
        // A failed re-read hides the pill rather than showing an old comparison as current.
        if (!controller.signal.aborted && current === generation.current) {
          previousRead.current = null;
          setPreviousFailedKey(previousKey);
        }
      });
    return () => controller.abort();
  }, [previousKey, data, reload, isFocused, foreground]);
  // A new range or filter shows the whole range again.
  useEffect(() => {
    setFocusedDayKey(null);
  }, [requestKey, selection]);
  useEffect(() => {
    if (!isFocused) {
      activeFilterPresentation.current = null;
      activeDatePresentation.current = null;
      setFilterPresentation(null);
      setDatePresentation(null);
    }
  }, [isFocused]);
  const rangeFailure = failure?.key === requestKey ? failure : null;
  const report = useMemo(
    () =>
      summary
        ? buildReportsPresentation({
            data,
            summary,
            range,
            nowMs: reportNow,
            selection,
            matchesFacets,
            themeMode: theme.mode,
          })
        : null,
    [data, summary, range, reportNow, selection, matchesFacets, theme.mode],
  );
  const segments = report?.visibleCategorySegments ?? [];
  const filterOptions = useMemo(
    () =>
      report?.filterOptions ?? [
        ...(loaded?.summary.categories ?? [])
          .filter(
            (c) =>
              !(data.categories ?? []).some((known) => known.id === c.key) &&
              c.key !== "uncategorized",
          )
          .map((c) => ({
            key: c.key,
            name: c.name,
            color: paletteColorFor(c.color ?? c.key, c.name, theme.mode),
            isUncategorized: false,
            isUnavailable: false,
          })),
        ...(data.categories ?? []).map((c) => ({
          key: c.id,
          name: c.name,
          color: paletteColorFor(c.color ?? c.id, c.name, theme.mode),
          icon: c.icon ?? null,
          isUncategorized: false,
          isUnavailable: false,
        })),
        {
          key: "uncategorized",
          name: "No activity",
          color: theme.textSecondary,
          isUncategorized: true,
          isUnavailable: false,
        },
        ...(selection.mode === "include"
          ? selection.keys
              .filter(
                (key) =>
                  key !== "uncategorized" &&
                  !(data.categories ?? []).some((c) => c.id === key) &&
                  !(loaded?.summary.categories ?? []).some(
                    (c) => c.key === key,
                  ),
              )
              .map((key) => ({
                key,
                name: "Unavailable activity",
                color: theme.textSecondary,
                isUncategorized: false,
                isUnavailable: true,
              }))
          : []),
      ],
    [
      data.categories,
      loaded?.summary.categories,
      report?.filterOptions,
      selection,
      theme.mode,
      theme.textSecondary,
    ],
  );
  const facetOptions = useMemo(() => ({
    tags: (data.tags ?? []).filter((tag) => !tag.id.startsWith("optimistic-tag:"))
      .map((tag) => ({ id: tag.id, label: `#${tag.name}` })),
    places: [
      { id: "no-place", label: "No place" },
      ...(data.places ?? []).map((place) => ({ id: place.id, label: placeDisplayName(place) })),
    ],
  }), [data.tags, data.places]);
  const facetChips = useMemo(() => reportFacetChips(facets, facetOptions), [facetOptions, facets]);
  const universe = filterOptions.map((option) => option.key);
  const panelWidth = split ? (contentWidth - 16) / 2 - 28 : contentWidth;
  const inlineLegend = split && panelWidth >= 412 * Math.min(fontScale, REPORT_TEXT_CAP.control);
  const columns = reportCompactNumericColumns(
    inlineLegend ? panelWidth - 184 : panelWidth,
    fontScale,
    segments.map((s) => compactDuration(s.durationMs / 1000)),
  );
  const measuredNumbers = useReportTextMeasure(
    ["100%", "<1%", columns.durationSample],
    { fontSize: columns.fontSize, fontVariant: ["tabular-nums"] },
    REPORT_TEXT_CAP.numeric,
  );
  columns.percentWidth = Math.max(
    measuredNumbers.widths["100%"] ?? columns.percentWidth,
    measuredNumbers.widths["<1%"] ?? 0,
  );
  columns.durationWidth =
    measuredNumbers.widths[columns.durationSample] ?? columns.durationWidth;
  const universeKey = JSON.stringify(universe);
  useEffect(() => {
    setFilterPresentation((current) =>
      current
        ? {
            ...current,
            draft: refreshReportFilterDraft(current.draft, universe),
          }
        : null,
    );
  }, [universeKey]);

  const restoreTriggerFocus = useCallback((calendar: boolean) => {
    requestAnimationFrame(() => {
      const node = findNodeHandle((calendar ? calendarRef : filterRef).current);
      if (node) AccessibilityInfo.setAccessibilityFocus(node);
    });
  }, []);
  const releaseFilterPresentation = useCallback((presentationId: number) => {
    if (activeFilterPresentation.current?.id !== presentationId) return;
    activeFilterPresentation.current = null;
    setFilterPresentation(null);
    if (reportsOwnerActive.current) restoreTriggerFocus(false);
  }, [restoreTriggerFocus]);
  const releaseDatePresentation = useCallback((presentationId: number) => {
    if (activeDatePresentation.current?.id !== presentationId) return;
    activeDatePresentation.current = null;
    setDatePresentation(null);
    if (reportsOwnerActive.current) restoreTriggerFocus(true);
  }, [restoreTriggerFocus]);
  const filterSheet = useMemo(
    () =>
      filterPresentation ? (
        <ReportFiltersSheet
          rootHosted={Boolean(onSheetPortalChange)}
          presentationId={filterPresentation.id}
          draft={filterPresentation.draft}
          options={filterOptions}
          facets={filterPresentation.facets}
          facetOptions={facetOptions}
          onChangeFacets={(nextFacets) =>
            setFilterPresentation((current) =>
              current?.id === filterPresentation.id ? { ...current, facets: nextFacets } : current,
            )
          }
          theme={theme}
          reduceMotion={reduceMotion}
          onChange={(nextDraft) =>
            setFilterPresentation((current) =>
              current?.id === filterPresentation.id
                ? { ...current, draft: nextDraft }
                : current,
            )
          }
          onApply={() => {
            const current = activeFilterPresentation.current;
            if (current?.id !== filterPresentation.id) return false;
            announceHero.current = true;
            setFocusedDayKey(null);
            setSelection(applyReportFilterDraft(current.draft));
            setFacets({ ...current.facets, description: current.facets.description?.trim() });
            return true;
          }}
          onDismissed={releaseFilterPresentation}
        />
      ) : null,
    [
      facetOptions,
      filterOptions,
      filterPresentation,
      reduceMotion,
      releaseFilterPresentation,
      theme,
    ],
  );
  const dateSheet = useMemo(
    () =>
      datePresentation ? (
        <ReportDateSheet
          rootHosted={Boolean(onSheetPortalChange)}
          presentationId={datePresentation.id}
          initial={datePresentation.initial}
          nowMs={nowMs}
          theme={theme}
          timeZoneId={timeZoneId}
          reduceMotion={reduceMotion}
          onApply={(value) => {
            if (activeDatePresentation.current?.id !== datePresentation.id)
              return false;
            announceHero.current = true;
            setFocusedDayKey(null);
            setChoice(value);
            return true;
          }}
          onDismissed={releaseDatePresentation}
        />
      ) : null,
    [
      datePresentation,
      nowMs,
      reduceMotion,
      releaseDatePresentation,
      theme,
      // An open picker's "today" and day labels follow the device zone, also when only the zone
      // changed (Codex Nice-to-have on #374).
      timeZoneId,
    ],
  );
  const presentedSheet = filterSheet ?? dateSheet;
  useEffect(() => {
    if (!onSheetPortalChange) return;
    onSheetPortalChange(presentedSheet);
  }, [onSheetPortalChange, presentedSheet]);
  useEffect(
    () => () => {
      onSheetPortalChange?.(null);
    },
    [onSheetPortalChange],
  );
  const filterCount = (selection.mode === "include" ? selection.keys.length : selection.mode === "none" ? 1 : 0) + facetChips.length;
  const filtered = selection.mode !== "all" || facetChips.length > 0;
  const activityChips = selection.mode === "include" ? selection.keys.map((key) => ({
    key, label: filterOptions.find((option) => option.key === key)?.name ?? "Unavailable activity",
  })) : selection.mode === "none" ? [{ key: "none", label: "No activities" }] : [];
  const appliedChips = [
    ...activityChips.map(({ key, label }) => ({
      key: `activity:${key}`, label,
      remove: () => setSelection((current) => {
        if (current.mode !== "include" || current.keys.length <= 1) return { mode: "all" };
        return normalizeReportSelection({ mode: "include", keys: current.keys.filter((id) => id !== key) }, universe);
      }),
    })),
    ...facetChips.map(({ kind, label, value }) => ({
      key: `${kind}:${value}`, label,
      remove: () => setFacets((current) => {
        if (kind === "description") return { ...current, description: undefined };
        return { ...current, [kind]: current[kind]?.filter((id) => id !== value) };
      }),
    })),
  ];
  const todayKey = formatLocalDateKey(new Date(nowMs));
  // Day stacks for the week columns and month grid: one per day bucket, with the selected activities.
  const days: ReportDayStack[] =
    report && range.bucketUnit === "day"
      ? report.buckets.map((bucket, index) => ({
          key: formatLocalDateKey(range.buckets[index].start),
          start: range.buckets[index].start,
          seconds: bucket.seconds,
          segments: bucket.segments,
        }))
      : [];
  const focusedDay = days.find((day) => day.key === focusedDayKey) ?? null;
  const heroSeconds = focusedDay
    ? focusedDay.seconds
    : (report?.selectedLoggedSeconds ?? 0);
  const previousSummary =
    previousKey === previousFailedKey
      ? undefined
      : previousKey && previousLoaded?.key === previousKey
      ? previousLoaded.summary
      : previousKey
        ? cache.current.get(previousKey)
        : undefined;
  const delta =
    report && previous && previousSummary && selection.mode !== "none"
      ? formatReportDelta(
          // This period cut at the same elapsed stretch as the previous read: the live total less
          // what was tracked since that cutoff (at most a few minutes, held on the phone).
          report.selectedLoggedSeconds -
            (previous.currentCutoff
              ? reportTrackedSeconds(
                  data,
                  { start: previous.currentCutoff, end: new Date(reportNow) },
                  reportNow,
                  selection,
                  matchesFacets,
                )
              : 0) -
            previousSummary.categories.reduce(
              (sum, category) =>
                sum +
                (reportSelectionIncludes(selection, category.key)
                  ? category.seconds
                  : 0),
              0,
            ),
          previous.comparison,
        )
      : null;
  const focusLabel = focusedDay
    ? formatLocaleDate(focusedDay.start, {
        weekday: "long",
        day: "numeric",
        month: "long",
      })
    : null;
  const heroSpokenLabel = report
    ? reportHeroSpokenLabel({
        delta,
        focusLabel,
        period: reportHeroPeriod(choice, range),
        spokenTotal: spokenReportDuration(heroSeconds),
      })
    : null;
  useEffect(() => {
    if (!announceHero.current || !heroSpokenLabel || !isFocused || !foreground) return;
    announceHero.current = false;
    AccessibilityInfo.announceForAccessibility(heroSpokenLabel);
  }, [heroSpokenLabel, isFocused, foreground]);
  const dailyGoalMinutes = data.user.dailyGoalMinutes;
  // Goal time per day of the week (UIA-043): covered time in activities that count, never the
  // logged sum — the same fresh report as the totals, or, from an older server, the phone's entries.
  const weekGoalSeconds =
    choice === "week" && !filtered && report
      ? (() => {
          const fromServer = report.buckets.every((bucket) => typeof bucket.goalSeconds === "number");
          const local = fromServer ? null : reportGoalSeconds(data, range.buckets, reportNow);
          return days.map((_, index) => (fromServer ? report.buckets[index]?.goalSeconds : local?.[index]) ?? 0);
        })()
      : null;
  const goalDays = weekGoalSeconds
    ? weekGoalDays(
        days.map((day, index) => ({ ...day, goalSeconds: weekGoalSeconds[index] ?? 0 })),
        nowMs,
        dailyGoalMinutes,
      )
    : [];
  // The weekly goal on Week (UIA-104 D4): this week's goal time against it.
  const weeklyGoalMinutes = data.user.weeklyGoalMinutes;
  const weeklyGoal =
    weekGoalSeconds && weeklyGoalMinutes && weeklyGoalMinutes > 0
      ? {
          goalSeconds: weeklyGoalMinutes * 60,
          seconds: weekGoalSeconds.reduce((sum, seconds) => sum + seconds, 0),
        }
      : null;
  const playBlocks = Boolean(report) && !blocksAnimated.current && !reduceMotion && resolved && isFocused;
  if (playBlocks && choice === "week" && days.some((day) => day.segments.length))
    blocksAnimated.current = true;
  const donutPeriodLabel =
    choice === "week"
      ? "This week"
      : choice === "today"
        ? "Today"
        : range.title;
  // More always says "More": the hero names the chosen range ("framed 1 Nov – 31 Jan"), so the
  // one-row header never reflows when the range changes (UIA-002); VoiceOver hears the range.
  const breakdownSeconds = focusedDay?.seconds ?? report?.selectedLoggedSeconds ?? 0;
  const breakdownSegments = focusedDay
    ? focusedDay.segments.flatMap((segment) => {
        const activity = segments.find(({ key }) => key === segment.key);
        return activity ? [{ ...segment, name: activity.categoryName }] : [];
      })
    : segments.map(({ key, categoryName: name, durationMs, color }) => ({
        key, name, seconds: durationMs / 1_000, color,
      }));
  const focusDay = (key: string | null) => {
    playHaptic("tick");
    announceHero.current = true;
    setFocusedDayKey(key);
  };
  const trend = report && (
    choice === "week" && days.length === 7 ? (
      <ReportWeekColumns
        animate={playBlocks}
        days={days}
        expanded={split}
        focusedKey={focusedDay?.key ?? null}
        onFocus={focusDay}
        theme={theme}
        todayKey={todayKey}
      />
    ) : choice === "month" ? (
      days.length ? <ReportMonthGrid days={days} theme={theme} todayKey={todayKey} /> : null
    ) : (
      <ReportActivityChart
        buckets={report.buckets}
        axisLayout={range.axisLayout}
        theme={theme}
        reduceMotion={reduceMotion || !isFocused || !foreground}
        semanticContextKey={`${requestKey}:${JSON.stringify(selection)}:${isFocused}:${foreground}:${Boolean(datePresentation)}:${Boolean(filterPresentation)}`}
        outsidePressDismissal={tooltipOutsidePress}
      />
    )
  );
  const weeklyWrapped = report && choice === "week" && days.length === 7 ? (
    <WeeklyWrapped
      key={range.buckets[0].key}
      activities={report.allCategorySegments}
      days={days}
      range={range}
      reduceMotion={reduceMotion}
      theme={theme}
      todayKey={todayKey}
    />
  ) : null;
  const goalStreak = goalDays.length && dailyGoalMinutes ? (
    <ReportGoalStreak
      days={goalDays}
      goalLabel={compactDuration(dailyGoalMinutes * 60)}
      reduceMotion={reduceMotion}
      week={weeklyGoal}
      theme={theme}
    />
  ) : null;
  const moreLabel = "More";
  const openFilters = () => {
    setTooltipOutsidePress((value) => value + 1);
    const id = ++presentationSequence.current;
    const presentation = {
      id,
      draft: openReportFilterDraft(selection, universe),
      facets,
    };
    activeFilterPresentation.current = presentation;
    setFilterPresentation(presentation);
  };
  const openRanges = () => {
    setTooltipOutsidePress((value) => value + 1);
    const id = ++presentationSequence.current;
    const presentation = { id, initial: choice };
    activeDatePresentation.current = presentation;
    setDatePresentation(presentation);
  };
  return (
    <View style={styles.tabScreenStack}>
      <View
        onLayout={(event) =>
          setContentWidth(Math.max(1, event.nativeEvent.layout.width - 32))
        }
        style={s.screen}
      >
        {measuredNumbers.probe}
        {/* Resolve the large-text layout before the range or its data can change. */}
        <View
          style={[s.titleRow, stackedHeader && s.stackedTitleRow]}
          testID="reports-header"
        >
          <Pressable
            accessible={false}
            onPress={() => setTooltipOutsidePress((value) => value + 1)}
            style={s.titlePress}
            testID="report-tooltip-outside-title"
          >
            <Text
              accessibilityRole="header"
              testID="reports-title"
              numberOfLines={1}
              maxFontSizeMultiplier={REPORT_TEXT_CAP.heading}
              style={[s.title, { color: theme.textPrimary }]}
            >
              Reports
            </Text>
          </Pressable>
          <View style={[s.headControls, split && s.wideControls]}>
            <Pressable
              ref={filterRef}
              accessibilityRole="button"
              accessibilityLabel={
                !filtered
                  ? "Filter reports, no filters applied"
                  : `Filter reports, ${filterCount} ${filterCount === 1 ? "filter" : "filters"} applied`
              }
              onPress={openFilters}
              style={[
                split ? s.filterAction : s.iconAction,
                {
                  backgroundColor:
                    filtered ? theme.accentSoft : theme.surfaceMuted,
                },
              ]}
              testID="reports-filter-button"
            >
              <CalendarGlyph kind="funnel" color={theme.textPrimary} />
              {split ? (
                <Text {...mobileTextProps("control")} style={[s.filterLabel, { color: theme.textPrimary }]}>Filters</Text>
              ) : null}
              {filtered ? (
                <Text
                  maxFontSizeMultiplier={REPORT_TEXT_CAP.small}
                  style={[
                    s.badge,
                    {
                      color: theme.textPrimary,
                      backgroundColor: theme.surfaceInset,
                    },
                  ]}
                >
                  {filterCount}
                </Text>
              ) : null}
            </Pressable>
            <View style={stackedHeader && s.stretchedSwitchSlot}>
              <ReportRangeSwitch
                choice={choice}
                expanded={split}
                moreAccessibilityLabel={`Choose report dates, ${range.title}`}
                moreLabel={moreLabel}
                moreRef={calendarRef}
                onChoose={(value) => {
                  if (value === choice) return;
                  playHaptic("tick");
                  setTooltipOutsidePress((current) => current + 1);
                  announceHero.current = true;
                  setFocusedDayKey(null);
                  setChoice(value);
                }}
                onMore={openRanges}
                reduceMotion={reduceMotion}
                stretch={stackedHeader}
                theme={theme}
              />
            </View>
          </View>
        </View>
        {appliedChips.length ? (
          <View style={s.appliedChips} testID="reports-applied-filters">
            {appliedChips.map((chip) => (
              <Pressable key={chip.key} accessibilityLabel={`Remove filter ${chip.label}`} accessibilityRole="button"
                onPress={() => {
                  announceHero.current = true;
                  chip.remove();
                }}
                style={[s.appliedChip, { backgroundColor: theme.surfaceMuted }]}>
                <Text maxFontSizeMultiplier={REPORT_TEXT_CAP.control} numberOfLines={1}
                  style={[s.appliedChipText, { color: theme.textPrimary }]}>{chip.label}</Text>
                <DayframeIcon color={theme.textSecondary} glyph={DAYFRAME_APP_ICONS.close} size={14} />
              </Pressable>
            ))}
          </View>
        ) : null}
        {report || (split && goalStreak) ? (
          <View style={split && s.wideSummary}>
            {report ? (
              <ReportHero
                delta={delta}
                focusLabel={split ? null : focusLabel}
                period={reportHeroPeriod(choice, range)}
                spokenTotal={spokenReportDuration(split ? report.selectedLoggedSeconds : heroSeconds)}
                theme={theme}
                total={compactDuration(split ? report.selectedLoggedSeconds : heroSeconds)}
              />
            ) : null}
            {split && goalStreak ? (
              <View style={[s.summaryGoal, { width: 320 * Math.min(fontScale, REPORT_TEXT_CAP.control) }]}>
                {goalStreak}
              </View>
            ) : null}
          </View>
        ) : null}
        {report && summary?.notLoggedSeconds ? (
          <ReportNotLogged seconds={summary.notLoggedSeconds} theme={theme} />
        ) : null}
        {!split && (choice === "week" || choice === "month") ? trend : null}
        {split ? null : goalStreak}
        {!report && rangeFailure ? (
          // Staging feedback B1: the Blocks unavailable state (no cached report for this range).
          <BlocksEmptyState
            actionAccessibilityLabel="Try loading this report range again"
            actionLabel="Try again"
            actionTestID="reports-unavailable-retry"
            glyph={rangeFailure.offline ? DAYFRAME_APP_ICONS.syncOffline : DAYFRAME_APP_ICONS.reports}
            message={
              rangeFailure.offline
                ? "Connect to the internet to load this range."
                : "Dayframe couldn't load this range. Try again in a moment."
            }
            onAction={() => setReload((value) => value + 1)}
            testID="reports-unavailable"
            theme={theme}
            title={rangeFailure.offline ? "You're offline" : "Report didn't load"}
          />
        ) : !report ? (
          <ReportLoadingFrame range={range} theme={theme} />
        ) : (
          <View style={split ? s.splitReports : undefined} testID={split ? "reports-split" : undefined}>
            {split && trend ? (
              <View style={[s.panel, { backgroundColor: theme.surface }]} testID="reports-trend-panel">
                <Text {...mobileTextProps("sectionHeading")} accessibilityRole="header"
                  style={[s.panelHeading, { color: theme.textPrimary }]}>{choice === "week" ? "Time by day" : "Time over this range"}</Text>
                {trend}
              </View>
            ) : null}
            <Pressable
              accessible={false}
              onPress={() => setTooltipOutsidePress((value) => value + 1)}
              style={[s.outsideDismissSurface, split && [s.panel, { backgroundColor: theme.surface }]]}
              testID="report-tooltip-outside-summary"
            >
              {split ? (
                <View style={s.breakdownHeader}>
                  <View style={s.breakdownTitle}>
                    <Text {...mobileTextProps("sectionHeading")} accessibilityRole="header"
                      style={[s.panelHeading, { color: theme.textPrimary }]}>Activity breakdown</Text>
                    <Text {...mobileTextProps("metadata")} style={{ color: theme.textSecondary }}>
                      {focusLabel ?? range.title}
                    </Text>
                  </View>
                  {focusedDay ? (
                    <Pressable accessibilityRole="button" onPress={() => focusDay(null)} style={s.clearDay}>
                      <Text {...mobileTextProps("metadata")} style={{ color: theme.textPrimary }}>Whole week</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
              {rangeFailure ? (
                <Text style={{ color: theme.textSecondary }}>
                  {rangeFailure.offline
                    ? "Saved report for this range. Connect to refresh."
                    : "Saved report for this range. It couldn't refresh just now."}
                </Text>
              ) : null}
              <ReportDonutCard
                combined={split}
                inlineLegend={inlineLegend}
                empty={
                  selection.mode === "none"
                    ? "No activities selected"
                    : breakdownSeconds === 0
                      ? selection.mode === "include"
                        ? "No logged time for the selected activities."
                        : "No tracked time yet."
                      : null
                }
                numberWidths={{
                  duration: columns.durationWidth,
                  fontSize: columns.fontSize,
                  gap: columns.gap,
                  percent: columns.percentWidth,
                }}
                onInteraction={() => setTooltipOutsidePress((value) => value + 1)}
                onScrubbingChange={onScrubbingChange}
                periodLabel={focusLabel ?? donutPeriodLabel}
                segments={breakdownSegments}
                theme={theme}
                totalSeconds={breakdownSeconds}
              />
            </Pressable>
          </View>
        )}
        {weeklyWrapped}
        {!split && choice !== "week" && choice !== "month" ? trend : null}
        {report && summary?.gettingAround && summary.gettingAround.totalSeconds > 0 ? (
          <ReportGettingAround reduceMotion={reduceMotion} summary={summary.gettingAround} theme={theme} />
        ) : null}
        {onSheetPortalChange ? null : presentedSheet}
      </View>
    </View>
  );
}
const s = StyleSheet.create({
  appliedChips: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  appliedChip: {
    alignItems: "center", flexDirection: "row", minHeight: 44, maxWidth: "100%",
    paddingHorizontal: 12, gap: 8, borderRadius: DAYFRAME_BLOCKS.radius.pill,
  },
  appliedChipText: { flexShrink: 1, fontSize: 14, fontWeight: "600" },
  screen: { gap: 14 },
  titleRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 12, rowGap: 10 },
  stackedTitleRow: { flexDirection: "column", flexWrap: "nowrap", alignItems: "stretch" },
  titlePress: { flexGrow: 1, flexShrink: 0 },
  wideSummary: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 20 },
  summaryGoal: { maxWidth: "100%" },
  wideControls: { flexWrap: "wrap" },
  filterAction: {
    flexDirection: "row", alignItems: "center", justifyContent: "center",
    minHeight: 44, paddingHorizontal: 12, gap: 6, borderRadius: DAYFRAME_BLOCKS.radius.pill,
  },
  filterLabel: { fontSize: 14, fontWeight: "700" },
  headControls: { flexDirection: "row", alignItems: "center", gap: 8 },
  stretchedSwitchSlot: { flex: 1, minWidth: 0 },
  title: { fontFamily: MOBILE_DISPLAY_FONT.bold, fontSize: 30, lineHeight: 36 },
  outsideDismissSurface: { gap: 14 },
  splitReports: { flexDirection: "row", alignItems: "stretch", gap: 16 },
  panel: { flexBasis: 0, flexGrow: 1, minWidth: 0, borderRadius: DAYFRAME_BLOCKS.radius.phoneCard, padding: 14, gap: 10 },
  breakdownHeader: { flexDirection: "row", alignItems: "center", gap: 8 },
  breakdownTitle: { flex: 1, minWidth: 0, gap: 3 },
  panelHeading: { fontFamily: MOBILE_DISPLAY_FONT.bold, fontSize: 20 },
  clearDay: { minHeight: 44, justifyContent: "center", alignItems: "center" },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  rangeAction: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  rangeLabel: { flex: 1, minWidth: 0, fontSize: 15, fontWeight: "600" },
  iconAction: {
    flexShrink: 0,
    width: 44,
    height: 44,
    borderRadius: DAYFRAME_BLOCKS.radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  badge: {
    position: "absolute",
    right: -2,
    top: -2,
    borderRadius: 10,
    paddingHorizontal: 4,
    fontSize: 10,
  },
  pill: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
  },
  chart: { alignItems: "center", paddingVertical: 8 },
});

// Memoised: the Dashboard re-renders every second while a block runs, and Reports formats every
// day it shows, so it renders only when its own props change (investigation 2026-10-12).
export const ReportsTab = memo(ReportsTabView);
