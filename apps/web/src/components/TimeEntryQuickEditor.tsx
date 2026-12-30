"use client";

import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DAYFRAME_APP_ICONS, type ClockFormat, type DayframePaletteKey, type RecentActivitySuggestion, type RecentActivitySuggestionCandidate } from "@dayframe/shared";
import { X } from "lucide-react";
import { ActivityChipGroup, editorChipCategories } from "@/components/blocks/ActivityChipGroup";
import { ConfirmDialog } from "@/components/blocks/ConfirmDialog";
import { blockStyle } from "@/lib/block-style";
import { DayframeIcon } from "@/components/blocks/DayframeIcon";
import { CategoryPicker, type CreateCategoryOutcome } from "@/components/CategoryPicker";
import { DatePickerPopover } from "@/components/DatePickerPopover";
import { InlineTagInput } from "@/components/InlineTagInput";
import { OverlapNotice } from "@/components/OverlapNotice";
import { TaskSuggestionsPanel } from "@/components/TaskSuggestionsPanel";
import { searchTaskSuggestions } from "@/lib/task-suggestion-search";
import {
  buildCalendarEntryCompactCreatePlan,
  buildCalendarEntryCompactSavePlan,
  calendarEntryCompactCreateInitialDraft,
  calendarEntryCompactDraftsHaveChanges,
  calendarEntryCompactInitialDraft,
  calendarEntryCompactTimesEdited,
  calendarEntryLocalDayOffset,
  emptyCalendarEntryCompactDirty,
  isCalendarEntryCompactTimeInputReadyToSynchronize,
  isCompleteCalendarEntryCompactDurationInput,
  keepTypedMeridiemTime,
  enforceTypedBlockLimit,
  inferTypedFinishDate,
  normalizeCalendarEntryCompactTypedTimes,
  synchronizeCalendarEntryCompactDraft,
  trySynchronizeCalendarEntryCompactDraft,
  type CalendarEntryCompactCreatePlan,
  type CalendarEntryCompactCreateSource,
  type CalendarEntryCompactDirty,
  type CalendarEntryCompactDraft,
  type CalendarEntryCompactEditableKey,
  type CalendarEntryCompactSavePlan
} from "@/lib/calendar-entry-compact-editor";
import { displayTypedTime, maskTimeInput } from "@/lib/calendar-grid";
import { useClockFormat } from "@/components/ClockFormat";
import { clientFetch } from "@/lib/client-auth-fetch";
import { dateTimeLocal, formatDuration, formatSourceLabel, formatTime } from "@/lib/format";
import { overlapNoticeForCandidate } from "@/lib/overlap-notice";
import { clampSplit, defaultSplit, newBlockCommandId, splitBounds, type SplitBounds } from "@/lib/time-entry-split";
import type { OverlapPeerEntry } from "@/lib/overlap-notice";
import type { CategoryRow, TagRow, TimeEntryRow } from "@/lib/queries";

export type TimeEntryQuickEditorMutationOutcome = { ok: true } | { ok: false; error: string };

type TimeEntryQuickEditorBusyAction = "delete" | "duplicate" | "save" | "split" | "start";

/**
 * A question the block asks at the top of its editor (a block that ran into a trip, location v4 design §7): one Yes
 * ("End it at 09:42") and "Keep it", compact pills. `onAnswer` holds the answer for Undo (void) or saves it at once and
 * resolves with why it was not saved (null: saved).
 */
export type TimeEntryQuickEditorQuestion = {
  text: string; yesLabel: string | null; noLabel: string;
  onAnswer: (yes: boolean) => void | Promise<string | null>;
};

type TimeEntryQuickEditorBaseProps = {
  capturedNow: Date;
  question?: TimeEntryQuickEditorQuestion | null;
  categories: CategoryRow[];
  isTimerBusy: boolean;
  onCreateCategory?: (name: string, color?: DayframePaletteKey, icon?: string) => Promise<CreateCategoryOutcome>;
  onDismiss: (options: { restoreFocus: boolean }) => void;
  peerEntries: OverlapPeerEntry[];
  taskSuggestions?: RecentActivitySuggestion[];
  /** The bootstrap's recent pool a typed Description searches (see `searchTaskSuggestions`). */
  taskSuggestionCandidates?: RecentActivitySuggestionCandidate[];
  tags: TagRow[];
};

export type TimeEntryQuickEditorProps = TimeEntryQuickEditorBaseProps & (
  | {
      mode: "entry";
      entry: TimeEntryRow;
      onDelete?: () => Promise<TimeEntryQuickEditorMutationOutcome | void> | TimeEntryQuickEditorMutationOutcome | void;
      onSave: (plan: CalendarEntryCompactSavePlan) => Promise<TimeEntryQuickEditorMutationOutcome>;
      onStartAgain?: () => Promise<TimeEntryQuickEditorMutationOutcome>;
      /** Split the finished block at a time: two blocks with the same details (card G). */
      onSplit?: (atMs: number) => Promise<TimeEntryQuickEditorMutationOutcome>;
      /** A new block with the same details (card G). */
      onDuplicate?: () => Promise<TimeEntryQuickEditorMutationOutcome>;
    }
  | {
      mode: "create";
      /** Add time: a window later today may be added (only a later day is refused, D2). */
      allowLaterToday?: boolean;
      source: CalendarEntryCompactCreateSource;
      onDraftChange: (plan: CalendarEntryCompactCreatePlan | null) => void;
      /** The signed-in `userId:workspaceId`. The one the editor opened with is the only one its block is saved for. */
      owner: string;
      onSave: (plan: CalendarEntryCompactCreatePlan, commandId: string, owner: string) => Promise<TimeEntryQuickEditorMutationOutcome>;
    }
);

export function useTimeEntryQuickEditor(props: TimeEntryQuickEditorProps) {
  const temporalErrorId = useId();
  const entry = props.mode === "entry" ? props.entry : null;
  const createSource = props.mode === "create" ? props.source : null;
  const onCreateDraftChange = props.mode === "create" ? props.onDraftChange : null;
  const [draft, setDraft] = useState<CalendarEntryCompactDraft>(() => (
    props.mode === "entry"
      ? calendarEntryCompactInitialDraft(props.entry)
      : calendarEntryCompactCreateInitialDraft(props.source)
  ));
  const [dirty, setDirty] = useState<CalendarEntryCompactDirty>(emptyCalendarEntryCompactDirty);
  const [error, setError] = useState<string | null>(null);
  const [isCategoryOpen, setIsCategoryOpen] = useState(false);
  const [openDatePicker, setOpenDatePicker] = useState<"start" | "finish" | null>(null);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [tagPanelOpen, setTagPanelOpen] = useState(false);
  const [dismissTagPanelsSignal, setDismissTagPanelsSignal] = useState(0);
  const [isBusy, setIsBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<TimeEntryQuickEditorBusyAction | null>(null);
  const [discardPrompt, setDiscardPrompt] = useState(false);
  const [isEntered, setIsEntered] = useState(false);
  const [isExiting, setIsExiting] = useState(false);
  const [now, setNow] = useState(props.capturedNow);
  const [activeTemporalOwner, setActiveTemporalOwner] = useState<"start" | "finish" | "duration" | null>(null);
  const [initialDraft, setInitialDraft] = useState<CalendarEntryCompactDraft>(() => (
    props.mode === "entry"
      ? calendarEntryCompactInitialDraft(props.entry)
      : calendarEntryCompactCreateInitialDraft(props.source)
  ));
  const panelRef = useRef<HTMLDivElement | null>(null);
  // An End date chosen in the date picker always wins over the typed End time's inferred day.
  const finishDateChosenRef = useRef(false);
  // A typed End (no date chosen) keeps the block within 24 h.
  const [finishTyped, setFinishTyped] = useState(false);
  const finishTypedRef = useRef(false);
  const descriptionRef = useRef<HTMLInputElement | null>(null);
  const descriptionInteractionRef = useRef<HTMLDivElement | null>(null);
  const suggestionsRef = useRef<HTMLDivElement | null>(null);
  const suppressSuggestionFocusRef = useRef(false);
  const categoryButtonRef = useRef<HTMLButtonElement | null>(null);
  const discardBackRef = useRef<HTMLButtonElement | null>(null);
  const discardPromptRef = useRef(false);
  const discardReturnFocusRef = useRef<HTMLElement | null>(null);
  const busyRef = useRef(false);
  const mutationReturnFocusRef = useRef<HTMLElement | null>(null);
  const closeTokenRef = useRef(0);
  const exitTimeoutRef = useRef<number | null>(null);
  const onDraftChangeRef = useRef(onCreateDraftChange);
  const previousStoppedAtRef = useRef(entry?.stoppedAt ?? null);
  // The copy of the block whose times this draft shows; edited times are saved against its version.
  const timesBaseRef = useRef(entry);
  const timesEdited = calendarEntryCompactTimesEdited(dirty, draft);
  // One save, retried or not, is one block.
  const [createCommandId] = useState(() => newBlockCommandId("manual"));
  const [createOwner] = useState(props.mode === "create" ? props.owner : "");
  const selectedCategory = props.categories.find((category) => category.id === draft.categoryId) ?? null;
  const taskSuggestions = useMemo(() => props.taskSuggestions ?? [], [props.taskSuggestions]);
  const taskSuggestionCandidates = props.taskSuggestionCandidates;
  const visibleTaskSuggestions = useMemo(() => {
    const query = draft.description.trim();
    if (!query) return taskSuggestions.slice(0, 5);
    return searchTaskSuggestions(taskSuggestionCandidates, taskSuggestions, query, 5);
  }, [draft.description, taskSuggestionCandidates, taskSuggestions]);
  const allowLaterToday = props.mode === "create" && Boolean(props.allowLaterToday);
  const preview = useMemo(() => {
    try {
      return {
        error: null,
        plan: enforceTypedBlockLimit(entry
          ? buildCalendarEntryCompactSavePlan({ draft, dirty, entry, now })
          : buildCalendarEntryCompactCreatePlan({
              allowLaterToday,
              draft,
              now,
              source: createSource as CalendarEntryCompactCreateSource
            }), finishTyped)
      };
    } catch (previewError) {
      return {
        error: previewError instanceof Error ? previewError.message : "Check the time values.",
        plan: null
      };
    }
  }, [allowLaterToday, createSource, dirty, draft, entry, finishTyped, now]);
  const hasUnsavedChanges = useMemo(
    () => calendarEntryCompactDraftsHaveChanges(initialDraft, draft, { running: Boolean(entry && !entry.stoppedAt) }),
    [draft, entry, initialDraft]
  );
  const hasUnsavedChangesRef = useRef(hasUnsavedChanges);
  useLayoutEffect(() => {
    hasUnsavedChangesRef.current = hasUnsavedChanges;
  }, [hasUnsavedChanges]);
  const controlsDisabled = isBusy || discardPrompt;
  const mutationBlockedByTimer = props.mode === "create" || !entry?.stoppedAt;
  const saveBlockedByTimer = mutationBlockedByTimer && props.isTimerBusy;

  const beginMutation = useCallback((action: TimeEntryQuickEditorBusyAction) => {
    if (busyRef.current) return false;
    const activeElement = document.activeElement;
    mutationReturnFocusRef.current = activeElement instanceof HTMLElement && panelRef.current?.contains(activeElement)
      ? activeElement
      : descriptionRef.current;
    busyRef.current = true;
    setBusyAction(action);
    setIsBusy(true);
    setError(null);
    setIsCategoryOpen(false);
    setOpenDatePicker(null);
    setDismissTagPanelsSignal((value) => value + 1);
    return true;
  }, []);

  const recoverMutation = useCallback((message: string) => {
    setError(message);
    busyRef.current = false;
    setBusyAction(null);
    setIsBusy(false);
    window.requestAnimationFrame(() => {
      const returnTarget = mutationReturnFocusRef.current;
      const canRestoreReturnTarget = Boolean(
        returnTarget?.isConnected &&
        !returnTarget.matches(":disabled") &&
        !returnTarget.closest("[inert]")
      );
      (canRestoreReturnTarget ? returnTarget : descriptionRef.current)?.focus({ preventScroll: true });
    });
  }, []);

  const updateField = useCallback(<Key extends CalendarEntryCompactEditableKey,>(
    key: Key,
    value: CalendarEntryCompactDraft[Key]
  ) => {
    if (busyRef.current) return;
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty((current) => ({ ...current, [key]: true }));
    setError(null);
  }, []);

  const applyTaskSuggestion = useCallback((suggestion: RecentActivitySuggestion) => {
    if (busyRef.current) return;
    setDraft((current) => ({
      ...current,
      categoryId: suggestion.categoryId ?? "",
      description: suggestion.description,
      tagNames: suggestion.tagNames
    }));
    setDirty((current) => ({
      ...current,
      categoryId: true,
      description: true,
      tagNames: true
    }));
    setError(null);
    setSuggestionsOpen(false);
    setDismissTagPanelsSignal((value) => value + 1);
    suppressSuggestionFocusRef.current = true;
    window.requestAnimationFrame(() => {
      descriptionRef.current?.focus({ preventScroll: true });
      window.setTimeout(() => {
        suppressSuggestionFocusRef.current = false;
      }, 0);
    });
  }, []);

  const temporalSource = useMemo(() => ({
    originalStartedAt: entry?.startedAt ?? (createSource as CalendarEntryCompactCreateSource).startedAt,
    originalStoppedAt: entry?.stoppedAt ?? createSource?.stoppedAt ?? null
  }), [createSource, entry]);

  const updateTemporalField = useCallback((
    key: "startedAtDate" | "startedAtTime" | "stoppedAtDate" | "stoppedAtTime" | "duration",
    value: string,
    owner: "start" | "finish" | "duration",
    commit = false
  ) => {
    if (busyRef.current) return;
    setActiveTemporalOwner(commit ? null : owner);
    if (key === "stoppedAtDate") {
      finishDateChosenRef.current = true;
      finishTypedRef.current = false;
      setFinishTyped(false);
    } else if (key === "stoppedAtTime" && !finishDateChosenRef.current) {
      finishTypedRef.current = true;
      setFinishTyped(true);
    }
    setDraft((current) => {
      const typed = { ...current, [key]: value, temporalOwner: owner };
      const isComplete = commit || (owner === "duration"
        ? isCompleteCalendarEntryCompactDurationInput(value)
        : isCalendarEntryCompactTimeInputReadyToSynchronize(value));
      if (!isComplete) return typed;
      // Only a complete time moves the day ("21:3" never drops the +1 early; Codex r1 on #504).
      const next = key === "stoppedAtTime" && !finishDateChosenRef.current ? inferTypedFinishDate(typed) : typed;
      const synchronized = trySynchronizeCalendarEntryCompactDraft({ ...temporalSource, draft: next, owner });
      if (!synchronized) return next;
      return !commit && (key === "startedAtTime" || key === "stoppedAtTime")
        ? keepTypedMeridiemTime(synchronized, key, value)
        : synchronized;
    });
    setDirty((current) => ({ ...current, [key]: true }));
    setError(null);
  }, [temporalSource]);

  const commitTemporalField = useCallback((owner: "start" | "finish" | "duration") => {
    if (busyRef.current) return;
    setActiveTemporalOwner(null);
    setDraft((current) => {
      if (current.temporalOwner !== owner) return current;
      // Leaving a time field commits what the shared reader understands (`15:1` → 15:10).
      const normalized = owner === "duration" ? current : normalizeCalendarEntryCompactTypedTimes(current);
      const committed = owner === "finish" && !finishDateChosenRef.current ? inferTypedFinishDate(normalized) : normalized;
      try {
        return synchronizeCalendarEntryCompactDraft({ ...temporalSource, draft: committed, owner });
      } catch {
        return { ...committed, temporalOwner: owner };
      }
    });
    setError(null);
  }, [temporalSource]);

  const finishDismiss = useCallback((restoreFocus: boolean) => {
    if (exitTimeoutRef.current !== null) {
      window.clearTimeout(exitTimeoutRef.current);
      exitTimeoutRef.current = null;
    }
    closeTokenRef.current += 1;
    props.onDismiss({ restoreFocus });
  }, [props]);

  const requestDismiss = useCallback((restoreFocus: boolean) => {
    if (busyRef.current) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion) {
      finishDismiss(restoreFocus);
      return;
    }
    const token = ++closeTokenRef.current;
    setIsExiting(true);
    if (exitTimeoutRef.current !== null) window.clearTimeout(exitTimeoutRef.current);
    exitTimeoutRef.current = window.setTimeout(() => {
      exitTimeoutRef.current = null;
      if (closeTokenRef.current === token) props.onDismiss({ restoreFocus });
    }, 90);
  }, [finishDismiss, props]);

  const showDiscardPrompt = useCallback(() => {
    if (discardPromptRef.current) return;
    const panel = panelRef.current;
    const activeElement = document.activeElement;
    discardReturnFocusRef.current = panel && activeElement instanceof HTMLElement && panel.contains(activeElement)
      ? activeElement
      : descriptionRef.current;
    discardPromptRef.current = true;
    setIsCategoryOpen(false);
    setOpenDatePicker(null);
    setDismissTagPanelsSignal((value) => value + 1);
    setDiscardPrompt(true);
    window.requestAnimationFrame(() => discardBackRef.current?.focus());
  }, []);

  const cancelDiscardPrompt = useCallback(() => {
    discardPromptRef.current = false;
    setDiscardPrompt(false);
    window.requestAnimationFrame(() => {
      const returnTarget = discardReturnFocusRef.current;
      (returnTarget?.isConnected ? returnTarget : descriptionRef.current)?.focus({ preventScroll: true });
    });
  }, []);

  const confirmDiscard = useCallback(() => {
    discardPromptRef.current = false;
    setDiscardPrompt(false);
    requestDismiss(false);
  }, [requestDismiss]);

  const attemptDismiss = useCallback((restoreFocus: boolean) => {
    if (busyRef.current) return;
    if (hasUnsavedChangesRef.current) {
      showDiscardPrompt();
      return;
    }
    requestDismiss(restoreFocus);
  }, [requestDismiss, showDiscardPrompt]);

  useEffect(() => () => {
    closeTokenRef.current += 1;
    discardPromptRef.current = false;
    if (exitTimeoutRef.current !== null) window.clearTimeout(exitTimeoutRef.current);
  }, []);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => setIsEntered(true));
    return () => window.cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    onDraftChangeRef.current = onCreateDraftChange;
  }, [onCreateDraftChange]);

  useEffect(() => {
    const previousStoppedAt = previousStoppedAtRef.current;
    const nextStoppedAt = entry?.stoppedAt ?? null;
    previousStoppedAtRef.current = nextStoppedAt;
    if (!entry) return;
    const base = timesBaseRef.current;
    const sameTimes = base?.startedAt === entry.startedAt && base.stoppedAt === entry.stoppedAt;
    if (sameTimes || !timesEdited || !previousStoppedAt) timesBaseRef.current = entry;
    if (previousStoppedAt && nextStoppedAt && !sameTimes && !timesEdited) {
      // Corrected elsewhere while open: show its times as they are now.
      const corrected = calendarEntryCompactInitialDraft(entry);
      const times = {
        startedAtDate: corrected.startedAtDate,
        startedAtTime: corrected.startedAtTime,
        stoppedAtDate: corrected.stoppedAtDate,
        stoppedAtTime: corrected.stoppedAtTime,
        duration: corrected.duration,
        durationSeconds: corrected.durationSeconds
      };
      setDraft((current) => ({ ...current, ...times }));
      setInitialDraft((current) => ({ ...current, ...times }));
    }
    if (previousStoppedAt || !nextStoppedAt) return;
    const stoppedDraft = calendarEntryCompactInitialDraft(entry);
    setDraft((current) => {
      const merged = {
        ...current,
        stoppedAtDate: stoppedDraft.stoppedAtDate,
        stoppedAtTime: stoppedDraft.stoppedAtTime,
        duration: stoppedDraft.duration,
        temporalOwner: "source" as const
      };
      const startWasEdited = current.startedAtDate !== stoppedDraft.startedAtDate ||
        current.startedAtTime !== stoppedDraft.startedAtTime;
      if (!startWasEdited) return merged;
      try {
        return synchronizeCalendarEntryCompactDraft({
          draft: { ...merged, temporalOwner: "finish" },
          originalStartedAt: entry.startedAt,
          originalStoppedAt: nextStoppedAt,
          owner: "finish"
        });
      } catch {
        return { ...merged, temporalOwner: "finish" };
      }
    });
    setInitialDraft((current) => ({
      ...current,
      stoppedAtDate: stoppedDraft.stoppedAtDate,
      stoppedAtTime: stoppedDraft.stoppedAtTime,
      duration: stoppedDraft.duration,
      durationSeconds: stoppedDraft.durationSeconds
    }));
  }, [entry, timesEdited]);

  useEffect(() => {
    if (!createSource) return;
    onDraftChangeRef.current?.(preview.plan as CalendarEntryCompactCreatePlan | null);
  }, [createSource, preview.plan]);

  useEffect(() => {
    if (!createSource && (!entry || entry.stoppedAt)) return undefined;
    const interval = window.setInterval(() => setNow(new Date()), 1_000);
    return () => window.clearInterval(interval);
  }, [createSource, entry]);

  useEffect(() => {
    if (!suggestionsOpen) return undefined;
    function closeOnOutside(event: MouseEvent) {
      const target = event.target as Node;
      if (
        !descriptionInteractionRef.current?.contains(target) &&
        !suggestionsRef.current?.contains(target)
      ) setSuggestionsOpen(false);
    }
    document.addEventListener("mousedown", closeOnOutside);
    return () => document.removeEventListener("mousedown", closeOnOutside);
  }, [suggestionsOpen]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      if (busyRef.current) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (discardPromptRef.current) {
        event.preventDefault();
        cancelDiscardPrompt();
        return;
      }
      // Only a Suggestions list on screen takes Escape; an empty one (nothing to suggest) lets the
      // first Escape close the editor.
      if (suggestionsOpen && visibleTaskSuggestions.length) {
        event.preventDefault();
        setSuggestionsOpen(false);
        suppressSuggestionFocusRef.current = true;
        descriptionRef.current?.focus({ preventScroll: true });
        window.setTimeout(() => {
          suppressSuggestionFocusRef.current = false;
        }, 0);
        return;
      }
      if (openDatePicker || tagPanelOpen) return;
      if (isCategoryOpen) {
        event.preventDefault();
        setIsCategoryOpen(false);
        categoryButtonRef.current?.focus();
        return;
      }
      event.preventDefault();
      attemptDismiss(true);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [attemptDismiss, cancelDiscardPrompt, isCategoryOpen, openDatePicker, suggestionsOpen, tagPanelOpen, visibleTaskSuggestions.length]);

  function handleTaskSuggestionKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (!suggestionsOpen || tagPanelOpen || !visibleTaskSuggestions.length) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setSuggestionsOpen(false);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      suggestionsRef.current?.querySelector<HTMLButtonElement>('[role="option"]')?.focus();
    }
  }

  function handleTaskSuggestionFocus() {
    if (suppressSuggestionFocusRef.current) {
      suppressSuggestionFocusRef.current = false;
      return;
    }
    setSuggestionsOpen(true);
  }

  async function save() {
    if (busyRef.current || saveBlockedByTimer) return;
    let plan: CalendarEntryCompactSavePlan | CalendarEntryCompactCreatePlan;
    try {
      const saveNow = new Date();
      // Save commits typed times as leaving the field does (`15:1` → 15:10).
      const normalized = normalizeCalendarEntryCompactTypedTimes(draft);
      const committed = finishTypedRef.current && !finishDateChosenRef.current ? inferTypedFinishDate(normalized) : normalized;
      plan = enforceTypedBlockLimit(props.mode === "entry"
        ? buildCalendarEntryCompactSavePlan({ draft: committed, dirty, entry: props.entry, now: saveNow })
        : buildCalendarEntryCompactCreatePlan({ allowLaterToday: props.allowLaterToday, draft: committed, now: saveNow, source: props.source }), finishTypedRef.current);
    } catch (planError) {
      setError(planError instanceof Error ? planError.message : "Check the time values.");
      return;
    }
    if (entry && Object.keys((plan as CalendarEntryCompactSavePlan).payload).length === 0) {
      finishDismiss(true);
      return;
    }
    const payload = props.mode === "entry" ? (plan as CalendarEntryCompactSavePlan).payload : null;
    // The first page's blocks carry `Date` values: `new Date` keeps their milliseconds, `Date.parse` does not.
    const timesVersion = new Date(timesBaseRef.current?.updatedAt ?? "").getTime();
    if (payload && entry?.stoppedAt && (payload.startedAt || payload.stoppedAt) && Number.isFinite(timesVersion)) {
      payload.expectedUpdatedAt = new Date(timesVersion).toISOString();
    }
    if (!beginMutation("save")) return;
    let outcome: TimeEntryQuickEditorMutationOutcome;
    try {
      outcome = props.mode === "entry"
        ? await props.onSave(plan as CalendarEntryCompactSavePlan)
        : await props.onSave(plan as CalendarEntryCompactCreatePlan, createCommandId, createOwner);
    } catch {
      outcome = { ok: false, error: "Unable to save this block. Check your connection and try again." };
    }
    if (!outcome.ok) {
      recoverMutation(outcome.error);
      return;
    }
    finishDismiss(true);
  }

  function handleDescriptionEnter(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      event.nativeEvent.isComposing || busyRef.current
    ) return;
    event.preventDefault();
    void save();
  }

  async function startAgain() {
    if (props.mode !== "entry" || !props.onStartAgain || busyRef.current || props.isTimerBusy) return;
    if (!beginMutation("start")) return;
    let outcome: TimeEntryQuickEditorMutationOutcome;
    try {
      outcome = await props.onStartAgain();
    } catch {
      outcome = { ok: false, error: "Unable to start this block again. Check your connection and try again." };
    }
    if (!outcome.ok) {
      recoverMutation(outcome.error);
      return;
    }
    finishDismiss(false);
  }

  // Split (card G): the line's time while its panel is open, else null.
  const [splitAtMs, setSplitAtMs] = useState<number | null>(null);
  const bounds = entry ? splitBounds(entry) : null;

  function openSplit() {
    if (!bounds || busyRef.current) return;
    setSplitAtMs((current) => current == null ? defaultSplit(bounds) : null);
    // The description's suggestions would sit over the split row (it opens above the fields).
    setSuggestionsOpen(false);
    setError(null);
  }

  function moveSplit(atMs: number) {
    if (bounds) setSplitAtMs(clampSplit(bounds, atMs));
  }

  function cancelSplit() {
    setSplitAtMs(null);
  }

  async function confirmSplit() {
    if (props.mode !== "entry" || !props.onSplit || splitAtMs == null || busyRef.current) return;
    // A split acts on the block as saved: never with edits that would be lost (Codex r1 on #596).
    if (hasUnsavedChangesRef.current) {
      setError("Save or discard your changes to split.");
      return;
    }
    if (!beginMutation("split")) return;
    let outcome: TimeEntryQuickEditorMutationOutcome;
    try {
      outcome = await props.onSplit(splitAtMs);
    } catch {
      outcome = { ok: false, error: "Unable to split this block. Check your connection and try again." };
    }
    if (!outcome.ok) {
      recoverMutation(outcome.error);
      return;
    }
    // The block itself is still there: focus goes back to it (Codex r1 on #596).
    finishDismiss(true);
  }

  async function duplicate() {
    if (props.mode !== "entry" || !props.onDuplicate || busyRef.current) return;
    if (!beginMutation("duplicate")) return;
    let outcome: TimeEntryQuickEditorMutationOutcome;
    try {
      outcome = await props.onDuplicate();
    } catch {
      outcome = { ok: false, error: "Unable to duplicate this block. Check your connection and try again." };
    }
    if (!outcome.ok) {
      recoverMutation(outcome.error);
      return;
    }
    // The block itself is still there: focus goes back to it (Codex r1 on #596).
    finishDismiss(true);
  }

  async function deleteEntry() {
    if (props.mode !== "entry" || !props.onDelete || busyRef.current) return;
    if (!beginMutation("delete")) return;
    try {
      const outcome = await props.onDelete();
      if (outcome && !outcome.ok) {
        recoverMutation(outcome.error);
        return;
      }
      finishDismiss(false);
    } catch {
      recoverMutation("Unable to delete this block. Check your connection and try again.");
    }
  }

  const title = entry
    ? entry.description?.trim() || entry.categoryName?.trim() || "Untitled block"
    : draft.description.trim() || selectedCategory?.name || "No activity";
  const previewError = activeTemporalOwner ? null : preview.error;
  const displayError = error ?? previewError;
  const startIsInvalid = Boolean(displayError && (/^Start\b/i.test(displayError) || /valid start/i.test(displayError)));
  const finishIsInvalid = Boolean(displayError && (/^Finish\b/i.test(displayError) || /valid finish/i.test(displayError)));
  const durationIsInvalid = Boolean(displayError && /duration/i.test(displayError));
  const isRunning = Boolean(entry && (!entry.stoppedAt || !draft.stoppedAtDate));
  const today = dateTimeLocal(now.toISOString()).slice(0, 10);
  const overlap = preview.plan
    ? overlapNoticeForCandidate({
        candidate: {
          startedAt: preview.plan.resolved.startedAt,
          stoppedAt: preview.plan.resolved.stoppedAt
        },
        entries: props.peerEntries,
        excludeEntryId: entry?.id ?? null
      })
    : null;
  const feedbackMode = discardPrompt
    ? "discard"
    : displayError
      ? "error"
      : overlap?.overlapCount
        ? "overlap"
        : "default";
  const finishDayOffset = isRunning ? 0 : calendarEntryLocalDayOffset(draft.startedAtDate, draft.stoppedAtDate);

  return {
    activeTemporalOwner,
    attemptDismiss,
    applyTaskSuggestion,
    busyAction,
    cancelDiscardPrompt,
    categoryButtonRef,
    commitTemporalField,
    selectedCategory,
    confirmDiscard,
    controlsDisabled,
    canSplit: Boolean(bounds) && !hasUnsavedChanges,
    cancelSplit,
    confirmSplit,
    deleteEntry,
    duplicate,
    moveSplit,
    openSplit,
    splitAtMs,
    splitBounds: bounds,
    descriptionRef,
    descriptionInteractionRef,
    discardBackRef,
    discardPrompt,
    dismissTagPanelsSignal,
    displayError,
    draft,
    feedbackMode,
    finishDayOffset,
    finishIsInvalid,
    handleDescriptionEnter,
    handleTaskSuggestionFocus,
    handleTaskSuggestionKeyDown,
    hasUnsavedChanges,
    isBusy,
    isCategoryOpen,
    isEntered,
    isExiting,
    isRunning,
    panelRef,
    preview,
    save,
    saveBlockedByTimer,
    setIsCategoryOpen,
    setOpenDatePicker,
    setSuggestionsOpen,
    setTagPanelOpen,
    startAgain,
    startIsInvalid,
    today,
    temporalErrorId,
    title,
    updateField,
    updateTemporalField,
    suggestionsOpen,
    suggestionsRef,
    visibleTaskSuggestions,
    durationIsInvalid
  };
}

export type TimeEntryQuickEditorController = ReturnType<typeof useTimeEntryQuickEditor>;

export function TimeEntryQuickEditorPanel({
  controller,
  props,
  showCancel = false,
  surface
}: {
  controller: TimeEntryQuickEditorController;
  props: TimeEntryQuickEditorProps;
  showCancel?: boolean;
  surface: "anchored" | "modal";
}) {
  const clock = useClockFormat();
  // Split's own button, for focus when its panel closes (card G).
  const splitButtonRef = useRef<HTMLButtonElement>(null);
  // The split row stays drawn while it closes (at its last time), then goes when its close ends. With Reduce
  // Motion it has no transition: it collapses at once and stays inert until it opens again.
  const splitOpen = controller.splitAtMs != null;
  const [splitShownAtMs, setSplitShownAtMs] = useState<number | null>(null);
  if (controller.splitAtMs != null && splitShownAtMs !== controller.splitAtMs) setSplitShownAtMs(controller.splitAtMs);
  const entry = props.mode === "entry" ? props.entry : null;
  const {
    busyAction,
    categoryButtonRef,
    commitTemporalField,
    controlsDisabled,
    descriptionInteractionRef,
    descriptionRef,
    discardBackRef,
    discardPrompt,
    displayError,
    draft,
    feedbackMode,
    finishDayOffset,
    finishIsInvalid,
    isBusy,
    isCategoryOpen,
    isRunning,
    panelRef,
    preview,
    saveBlockedByTimer,
    startIsInvalid,
    suggestionsOpen,
    suggestionsRef,
    temporalErrorId,
    today,
    title,
    visibleTaskSuggestions
  } = controller;
  const finishDescription = finishDayOffset === 1
    ? "End time, one day after Start"
    : finishDayOffset > 1
      ? `End time, ${finishDayOffset} days after Start`
      : "End time";
  // Blocks editor head (prototype "Edit block"): an eyebrow with the day (or Recording) and the title.
  // The `@` Activities list works the same for a new block as for an existing one; a new
  // block has no id yet, so its picks carry a fixed scope.
  const mentionScope = props.mode === "entry" ? props.entry.id : "new-block";
  const editorHeading = props.mode === "entry" ? (isRunning ? "Running block" : "Edit block") : "New block";
  const editorEyebrow = isRunning ? "Recording" : formatEyebrowDate(draft.startedAtDate);
  // The chip set follows the last activity chosen, so clearing a chip chosen through "All
  // activities" keeps it (and keyboard focus) in place instead of removing it.
  const [chipAnchorId, setChipAnchorId] = useState(draft.categoryId);
  if (draft.categoryId && draft.categoryId !== chipAnchorId) setChipAnchorId(draft.categoryId);

  function saveButton() {
    return (
      <button
        type="button"
        className="calendar-compact-save"
        // "Add" on the button (it never wraps, WUI-004); the name keeps what is added.
        aria-label={entry ? undefined : "Add block"}
        aria-busy={busyAction === "save" || undefined}
        disabled={isBusy || saveBlockedByTimer || !preview.plan}
        onClick={() => void controller.save()}
      >
        {entry ? "Save" : "Add"}
      </button>
    );
  }

  function cancelButton() {
    return showCancel ? (
      <button
        type="button"
        className="calendar-compact-cancel"
        disabled={isBusy}
        onClick={() => controller.attemptDismiss(true)}
      >
        Cancel
      </button>
    ) : null;
  }

  return (
    <div
      ref={panelRef}
      className="calendar-compact-editor-panel"
      data-editor-surface={surface}
      data-testid="time-entry-quick-editor"
      role="dialog"
      aria-label={entry ? `Edit ${title}` : "New block"}
      aria-busy={isBusy || undefined}
      aria-modal={surface === "modal"}
      // While "Discard unsaved changes?" asks, only its two buttons can be reached.
      inert={discardPrompt || undefined}
    >
      {busyAction ? (
        <span className="sr-only" role="status" aria-live="polite">
          {busyAction === "delete" ? "Deleting block…" : busyAction === "start" ? "Starting block…"
            : busyAction === "split" ? "Splitting block…" : busyAction === "duplicate" ? "Duplicating block…" : "Saving block…"}
        </span>
      ) : null}
      <div className="calendar-compact-editor-header df-ed-head">
        <div>
          <p className="df-ed-eyebrow">{editorEyebrow}</p>
          <h2>{editorHeading}</h2>
          {/* Log automatically (PRD D17): where an auto-logged visit's block came from. */}
          {entry?.source === "location_auto_log" ? (
            <p className="df-ed-source" data-testid="time-entry-source">
              {formatSourceLabel(entry.source, { placeName: entry.placeName })}
            </p>
          ) : null}
        </div>
        {/* The block's own actions as icon buttons, top right (owner, 21 Oct 2026, superseding
            WUI-006's footer pills): ▶ Start again · trash Delete (Discard while running) · gap · ✕,
            with the registry glyphs and tooltips the List and Today rows use. */}
        <div className="calendar-compact-editor-icons">
          {entry?.stoppedAt && props.mode === "entry" && props.onStartAgain ? (
            <button
              className="calendar-compact-icon-action"
              type="button"
              aria-label={`Start again: ${title}`}
              aria-busy={busyAction === "start" || undefined}
              data-tip="Start again"
              disabled={controlsDisabled || props.isTimerBusy}
              onClick={() => void controller.startAgain()}
            >
              <DayframeIcon fill="currentColor" glyph="play" size={15} strokeWidth={0} />
            </button>
          ) : null}
          {/* Card G: Split (a line on the block's time bar) and Duplicate, for a finished block with no unsaved
              changes, as icon actions beside Start again. */}
          {entry?.stoppedAt && props.mode === "entry" && props.onSplit && controller.splitBounds ? (
            <button
              ref={splitButtonRef}
              className="calendar-compact-icon-action"
              type="button"
              aria-label={`Split ${title}`}
              aria-expanded={controller.splitAtMs != null}
              aria-busy={busyAction === "split" || undefined}
              data-tip={controller.canSplit ? "Split" : "Save or discard your changes to split"}
              disabled={controlsDisabled || !controller.canSplit}
              onClick={controller.openSplit}
            >
              <DayframeIcon glyph={DAYFRAME_APP_ICONS.split} size={16} />
            </button>
          ) : null}
          {entry?.stoppedAt && props.mode === "entry" && props.onDuplicate ? (
            <button
              className="calendar-compact-icon-action"
              type="button"
              aria-label={`Duplicate ${title}`}
              aria-busy={busyAction === "duplicate" || undefined}
              data-tip={controller.hasUnsavedChanges ? "Save or discard your changes to duplicate" : "Duplicate"}
              disabled={controlsDisabled || controller.hasUnsavedChanges}
              onClick={() => void controller.duplicate()}
            >
              <DayframeIcon glyph="copy" size={16} />
            </button>
          ) : null}
          {props.mode === "entry" && props.onDelete ? (
            <button
              className="calendar-compact-icon-action is-danger"
              type="button"
              // The tooltip's word leads the name (WCAG 2.5.3), then which block.
              aria-label={isRunning ? `Discard ${title}` : `Delete ${title}`}
              aria-busy={busyAction === "delete" || undefined}
              data-tip={isRunning ? "Discard" : "Delete"}
              disabled={controlsDisabled}
              onClick={() => void controller.deleteEntry()}
            >
              <DayframeIcon glyph="trash-2" size={18} />
            </button>
          ) : null}
          <button
            className="calendar-compact-icon-action is-close"
            type="button"
            aria-label="Close editor"
            data-tip="Close"
            disabled={controlsDisabled}
            onClick={() => controller.attemptDismiss(true)}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      </div>

      {props.question && props.mode === "entry" ? (
        <BlockQuestionCard disabled={controlsDisabled} hasUnsavedChanges={controller.hasUnsavedChanges} question={props.question}
          onAnswered={() => props.onDismiss({ restoreFocus: true })} />
      ) : null}

      {/* The split row's single transition owner: rows 0fr ↔ 1fr with opacity, entering from closed
          (@starting-style) and kept until its close has finished, so the fields below move, not jump. */}
      {splitShownAtMs != null && controller.splitBounds ? (
        <div className="calendar-compact-split-wrap" data-open={splitOpen} inert={!splitOpen}
          onTransitionEnd={(event) => {
            // The height ends last (the fade is shorter): only then is the row gone (Codex r2 on #596).
            if (event.target === event.currentTarget && event.propertyName === "grid-template-rows" && !splitOpen) setSplitShownAtMs(null);
          }}>
          <div className="calendar-compact-split-body">
            <SplitLine bounds={controller.splitBounds} atMs={controller.splitAtMs ?? splitShownAtMs} canConfirm={controller.canSplit} clock={clock}
              color={controller.selectedCategory?.color} colorName={controller.selectedCategory?.name} disabled={controlsDisabled}
              open={splitOpen}
              onCancel={() => {
                controller.cancelSplit();
                window.requestAnimationFrame(() => splitButtonRef.current?.focus({ preventScroll: true }));
              }} onConfirm={() => void controller.confirmSplit()} onMove={controller.moveSplit} />
          </div>
        </div>
      ) : null}
      <div className="calendar-compact-editor-fields">
        <div className="calendar-compact-editor-description time-entry-quick-description">
          <label className="sr-only" htmlFor="time-entry-quick-description">Description</label>
          <div className="time-entry-quick-description-control" ref={descriptionInteractionRef}>
            <InlineTagInput
              activities={props.categories}
              ariaLabel="Description"
              className="time-entry-quick-tags"
              closeSignal={controller.dismissTagPanelsSignal}
              completionScope={mentionScope}
              disabled={controlsDisabled}
              inputId="time-entry-quick-description"
              inputRef={descriptionRef}
              onActivityChoose={(categoryId, description, _trigger, scope) => {
                if (scope !== mentionScope) return;
                controller.updateField("categoryId", categoryId);
                controller.updateField("description", description);
                controller.setSuggestionsOpen(false);
              }}
              onChange={(value) => {
                controller.updateField("description", value);
                controller.setSuggestionsOpen(true);
              }}
              onClick={() => controller.setSuggestionsOpen(true)}
              onFocus={controller.handleTaskSuggestionFocus}
              onHashtagPanelChange={(open) => {
                controller.setTagPanelOpen(open);
                if (open) controller.setSuggestionsOpen(false);
              }}
              onInputKeyDown={controller.handleTaskSuggestionKeyDown}
              onEnter={controller.handleDescriptionEnter}
              onSelectedTagNamesChange={(tagNames) => controller.updateField("tagNames", tagNames)}
              placeholder={isRunning ? "What are you working on?" : "What did you work on?"}
              portal
              selectedTagNames={draft.tagNames}
              tags={props.tags}
              value={draft.description}
            />
            {visibleTaskSuggestions.length ? (
              <TaskSuggestionsPanel
                anchorRef={descriptionInteractionRef}
                isBusy={isBusy}
                isOpen={suggestionsOpen}
                onClose={() => controller.setSuggestionsOpen(false)}
                onSelect={controller.applyTaskSuggestion}
                panelRef={suggestionsRef}
                portal
                suggestions={visibleTaskSuggestions}
              />
            ) : null}
          </div>
        </div>

        <ActivityChipGroup
          categories={editorChipCategories(props.categories, chipAnchorId)}
          maxRows={2}
          disabled={controlsDisabled}
          onSelect={(categoryId) => controller.updateField("categoryId", categoryId)}
          selectedId={draft.categoryId}
          trailing={
            <CategoryPicker
              categories={props.categories}
              disabled={controlsDisabled}
              menuId="time-entry-quick-category-menu"
              onBeforeOpen={() => controller.setSuggestionsOpen(false)}
              onCreateCategory={props.onCreateCategory}
              onOpenChange={controller.setIsCategoryOpen}
              onSelect={(categoryId) => controller.updateField("categoryId", categoryId)}
              open={isCategoryOpen}
              portal={Boolean(props.onCreateCategory)}
              selectedId={draft.categoryId}
              triggerRef={categoryButtonRef}
              variant="more"
            />
          }
        />

        <div className="calendar-compact-temporal-fields" data-clock={clock}>
          <div className="calendar-compact-moment-field">
            <div className="df-card-label-row">
              <span className="calendar-compact-field-label">Start</span>
              <DatePickerPopover
                ariaLabel={`Choose Start date, currently ${formatAccessibleDate(draft.startedAtDate)}`}
                className="calendar-compact-date-picker"
                disabled={controlsDisabled}
                label={formatShortDate(draft.startedAtDate)}
                onChange={(date) => controller.updateTemporalField("startedAtDate", date, "start", true)}
                onOpenChange={(open) => {
                  if (open) controller.setSuggestionsOpen(false);
                  controller.setOpenDatePicker((current) => open ? "start" : current === "start" ? null : current);
                }}
                panelClassName="calendar-compact-date-picker-panel time-entry-quick-editor-nested-surface"
                panelLabel="Choose Start date"
                portal
                max={today}
                today={today}
                triggerClassName="df-card-date"
                value={draft.startedAtDate}
                            />
            </div>
            <div className="calendar-compact-date-time-controls">
              <input
                aria-describedby={feedbackMode === "error" && startIsInvalid ? temporalErrorId : undefined}
                aria-invalid={startIsInvalid || undefined}
                aria-label="Start time"
                disabled={controlsDisabled}
                inputMode={clock === "12h" ? "text" : "numeric"}
                onBlur={() => commitTemporalField("start")}
                onChange={(event) => controller.updateTemporalField("startedAtTime", maskTimeInput(event.target.value), "start")}
                placeholder={displayTypedTime("08:30", clock)}
                type="text"
                // While typing, the field shows exactly what was typed; it reads in the device's format
                // once left (Codex r2 on #446: never append " AM" under the caret).
                value={controller.activeTemporalOwner === "start" ? draft.startedAtTime : displayTypedTime(draft.startedAtTime, clock)}
              />
            </div>
          </div>

          <div className="calendar-compact-moment-field">
            <div className="df-card-label-row">
              <span className="calendar-compact-field-label">End</span>
              {isRunning ? null : (
                <DatePickerPopover
                  ariaLabel={`Choose End date, currently ${formatAccessibleDate(draft.stoppedAtDate)}`}
                  className="calendar-compact-date-picker"
                  disabled={controlsDisabled}
                  label={formatShortDate(draft.stoppedAtDate)}
                  onChange={(date) => controller.updateTemporalField("stoppedAtDate", date, "finish", true)}
                  onOpenChange={(open) => {
                    if (open) controller.setSuggestionsOpen(false);
                    controller.setOpenDatePicker((current) => open ? "finish" : current === "finish" ? null : current);
                  }}
                  panelClassName="calendar-compact-date-picker-panel time-entry-quick-editor-nested-surface"
                  panelLabel="Choose End date"
                  portal
                  max={today}
                  today={today}
                  triggerClassName="df-card-date"
                  value={draft.stoppedAtDate}
                />
              )}
            </div>
            {isRunning ? (
              <div className="calendar-compact-running-value">Running</div>
            ) : (
              <div className="calendar-compact-date-time-controls">
                <input
                  aria-describedby={feedbackMode === "error" && finishIsInvalid ? temporalErrorId : undefined}
                  aria-invalid={finishIsInvalid || undefined}
                  aria-label={finishDescription}
                  disabled={controlsDisabled}
                  inputMode={clock === "12h" ? "text" : "numeric"}
                  onBlur={() => commitTemporalField("finish")}
                  onChange={(event) => controller.updateTemporalField("stoppedAtTime", maskTimeInput(event.target.value), "finish")}
                  placeholder={displayTypedTime("09:15", clock)}
                  type="text"
                  value={controller.activeTemporalOwner === "finish" ? draft.stoppedAtTime : displayTypedTime(draft.stoppedAtTime, clock)}
                />
                {finishDayOffset > 0 ? (
                  <span className="calendar-compact-day-offset" aria-hidden="true" title={finishDescription}>+{finishDayOffset}</span>
                ) : null}
              </div>
            )}
          </div>

          {isRunning ? (
            <div className="calendar-compact-duration-field">
              <span className="calendar-compact-field-label">Duration</span>
              <div className="calendar-compact-duration is-readonly" aria-label="Elapsed time">
                <span className="tabular">
                  {preview.plan ? formatDuration(preview.plan.durationSeconds) : "—"}
                </span>
              </div>
            </div>
          ) : (
            <label className="calendar-compact-duration-input">
              <span>Duration</span>
              <input
                aria-describedby={feedbackMode === "error" && controller.durationIsInvalid ? temporalErrorId : undefined}
                aria-invalid={controller.durationIsInvalid || undefined}
                aria-label="Duration"
                disabled={controlsDisabled}
                inputMode="text"
                onBlur={() => commitTemporalField("duration")}
                onChange={(event) => controller.updateTemporalField("duration", event.target.value.replace(/[^\dhm:\s]/gi, ""), "duration")}
                placeholder="30m"
                type="text"
                value={draft.duration}
              />
            </label>
          )}
        </div>
      </div>

      {/* Footer (prototype "Edit block", WUI-004): a note (an error or an overlap) on its own line
          above the actions, never squeezing them; then just Cancel and Save on the right. */}
      <div className="calendar-compact-editor-footer df-ed-foot" data-feedback-mode={feedbackMode}>
        <div
          className={`df-ed-note${feedbackMode === "error" || feedbackMode === "overlap" ? " is-shown" : ""}`}
          aria-hidden={feedbackMode !== "error" && feedbackMode !== "overlap"}
        >
          <div className={`calendar-compact-feedback-copy${feedbackMode === "error" ? " is-error" : ""}`}>
            {feedbackMode === "error" && displayError ? (
              <p id={temporalErrorId} role="alert" aria-atomic="true" aria-live="assertive">{displayError}</p>
            ) : null}
            {feedbackMode === "overlap" && preview.plan ? (
              <OverlapNotice
                compact
                candidate={{
                  startedAt: preview.plan.resolved.startedAt,
                  stoppedAt: preview.plan.resolved.stoppedAt
                }}
                entries={props.peerEntries}
                excludeEntryId={entry?.id ?? null}
              />
            ) : null}
          </div>
        </div>
        <div className="df-ed-actions">
          <div className="df-ed-actions-end">
            {cancelButton()}
            {saveButton()}
          </div>
        </div>
      </div>
      {/* Unsaved changes ask once, in the shared confirmation (WUI-005); it is part of the editor's
          interaction boundary, so pressing it never counts as a press outside the editor. */}
      <ConfirmDialog
        body="Your changes to this block will be lost."
        cancelLabel="Go back"
        cancelRef={discardBackRef}
        confirmLabel="Discard"
        onCancel={controller.cancelDiscardPrompt}
        onConfirm={controller.confirmDiscard}
        open={discardPrompt}
        surfaceClassName="time-entry-quick-editor-nested-surface"
        title="Discard unsaved changes?"
      />
    </div>
  );
}

/**
 * The block's question at the top of its editor (design §7), in the owner's compact pills (one Yes only, 44 px
 * targets). It enters with the editor (the editor owns the motion; nothing of its own moves, so Reduce Motion needs no
 * other path). An answer closes the editor; one saved at once keeps the editor and says why when it was refused. With
 * unsaved changes it waits, so an answer never drops an edit.
 */
function BlockQuestionCard({ disabled, hasUnsavedChanges, onAnswered, question }: {
  disabled: boolean; hasUnsavedChanges: boolean; onAnswered: () => void; question: TimeEntryQuickEditorQuestion;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const off = disabled || busy || hasUnsavedChanges;
  async function answer(yes: boolean) {
    const result = question.onAnswer(yes);
    if (result) {
      setBusy(true);
      setError(null);
      const failure = await result;
      if (!alive.current) return;
      setBusy(false);
      if (failure) {
        setError(failure);
        return;
      }
    }
    onAnswered();
  }
  return (
    <div className="location-correction-question calendar-compact-question" role="group" aria-label={`${question.text}, Needs a look`}
      aria-busy={busy || undefined}>
      <b>{question.text}</b>
      {hasUnsavedChanges ? <small>Save or discard your changes to answer.</small> : null}
      <div className="location-correction-question-answers">
        {question.yesLabel ? (
          <button className="ui-button timeline-check-log is-compact" disabled={off} onClick={() => void answer(true)} type="button">{question.yesLabel}</button>
        ) : null}
        <button className="ui-button ui-button-secondary is-compact" disabled={off} onClick={() => void answer(false)} type="button">{question.noLabel}</button>
      </div>
      {error ? <p className="calendar-compact-question-error" role="alert">{error}</p> : null}
    </div>
  );
}

export function TimeEntryQuickEditorModal(props: Omit<Extract<TimeEntryQuickEditorProps, { mode: "entry" }>, "mode" | "onDismiss"> & {
  onClose: () => void;
}) {
  return <QuickEditorModal modalProps={{ ...props, mode: "entry", onDismiss: props.onClose }} />;
}

/**
 * The same editor opened to add a finished block (web UI audit WUI-025, owner 17 Oct 2026): the
 * timer's Add time and the palette open this "New block" modal instead of a separate dialog.
 */
export function TimeEntryQuickCreateModal({ fallbackFocus, ...props }: Omit<Extract<TimeEntryQuickEditorProps, { mode: "create" }>, "mode" | "onDismiss" | "onDraftChange"> & {
  /**
   * Where focus goes on close when what had focus at opening is gone (the palette that opened
   * Add time closes as it does; Codex r1 on #468).
   */
  fallbackFocus?: () => HTMLElement | null;
  onClose: () => void;
}) {
  return (
    <QuickEditorModal
      fallbackFocus={fallbackFocus}
      modalProps={{ ...props, mode: "create", onDismiss: props.onClose, onDraftChange: ignoreDraftChange }}
    />
  );
}

function ignoreDraftChange() {
  // Only Calendar draws a live create preview.
}

function QuickEditorModal({
  fallbackFocus,
  modalProps
}: {
  fallbackFocus?: () => HTMLElement | null;
  modalProps: TimeEntryQuickEditorProps;
}) {
  const controller = useTimeEntryQuickEditor(modalProps);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const fallbackFocusRef = useRef(fallbackFocus);
  useLayoutEffect(() => {
    fallbackFocusRef.current = fallbackFocus;
  });

  useLayoutEffect(() => {
    previouslyFocusedRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = window.requestAnimationFrame(() => controller.descriptionRef.current?.focus());
    return () => {
      window.cancelAnimationFrame(frame);
      const previous = previouslyFocusedRef.current;
      const target = previous && previous.isConnected && previous !== document.body ? previous : fallbackFocusRef.current?.();
      target?.focus({ preventScroll: true });
      // A Discard under Reduce Motion unmounts the editor while its confirmation still holds the
      // page inert, so that focus is refused; try once more when the page is interactive again
      // (Codex r2 on #469).
      if (target && target.closest("[inert]")) {
        window.requestAnimationFrame(() => {
          if (target.isConnected && !target.closest("[inert]") && (document.activeElement === document.body || !document.activeElement)) {
            target.focus({ preventScroll: true });
          }
        });
      }
    };
  }, [controller.descriptionRef]);

  useEffect(() => {
    function containFocus(event: KeyboardEvent) {
      if (event.key !== "Tab") return;
      const roots = [
        controller.panelRef.current,
        ...document.querySelectorAll<HTMLElement>(".time-entry-quick-editor-nested-surface")
      ].filter((root): root is HTMLElement => Boolean(root));
      const focusable = roots.flatMap((root) => [...root.querySelectorAll<HTMLElement>(
        'button:not([disabled]):not([inert] *), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
      )]).filter((element) => element.offsetParent !== null && !element.closest("[inert]"));
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", containFocus);
    return () => document.removeEventListener("keydown", containFocus);
  }, [controller.panelRef]);

  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      className="time-entry-quick-editor-modal-backdrop"
      data-testid="time-entry-quick-editor-modal"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) controller.attemptDismiss(false);
      }}
    >
      <div className={`time-entry-quick-editor-modal${controller.isEntered ? " is-entered" : ""}${controller.isExiting ? " is-exiting" : ""}`}>
        <TimeEntryQuickEditorPanel controller={controller} props={modalProps} showCancel surface="modal" />
      </div>
    </div>,
    document.body
  );
}

export async function saveTimeEntryQuickEdit(entryId: string, plan: CalendarEntryCompactSavePlan) {
  try {
    const response = await clientFetch(`/api/time-entries/${entryId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(plan.payload)
    });
    if (!response.ok) {
      let message = `Unable to save this block: ${response.status}`;
      try {
        const payload = (await response.json()) as { error?: string };
        message = payload.error ?? message;
      } catch {
        // Keep the status fallback when the response is not JSON.
      }
      return { ok: false, error: message } as const;
    }
    if (plan.payload.startedAt || plan.payload.stoppedAt) {
      try {
        const { updatedAt } = (await response.json()) as { updatedAt?: unknown };
        if (typeof updatedAt === "string") return { ok: true, updatedAt } as const;
      } catch {
        // A successful save can still use the normal refresh if the response has no version.
      }
    }
    return { ok: true } as const;
  } catch {
    return { ok: false, error: "Unable to save this block. Check your connection and try again." } as const;
  }
}

/** The date beside a time box's label ("Fri 30 Oct"): quiet text that opens the picker (the card kit has no calendar icon). */
function formatShortDate(dateKey: string) {
  const [year, month, day] = dateKey.split("-").map(Number);
  if (!year || !month || !day) return dateKey;
  return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" }).format(new Date(year, month - 1, day)).replace(",", "");
}

function formatAccessibleDate(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return value;
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric"
  }).format(new Date(year, month - 1, day, 12));
}

function formatEyebrowDate(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return value;
  return new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" }).format(new Date(year, month - 1, day, 12));
}

/**
 * Card G: where to split a block. Its time bar with a line to drag (a slider in whole minutes, so arrow keys
 * move it a minute at a time), both halves as they will be, Split and Keep as one. It appears at once in the
 * editor (no movement of its own); focus goes to the line, and back to Split when it closes.
 */
/** The share of the bar a half needs to hold its label (about 26 px of 144). */
const SPLIT_LABEL_ROOM = 0.14;

export function SplitLine({ atMs, bounds, canConfirm, clock, color, colorName, disabled, lineRef: hostLineRef, onCancel, onConfirm, onMove, open }: {
  atMs: number;
  bounds: SplitBounds;
  /** False while the editor has unsaved changes: the split would act on the block as saved. */
  canConfirm: boolean;
  clock: ClockFormat;
  /** The block's activity colour (the bar is drawn in it, as the block is). */
  color?: string | null;
  colorName?: string;
  disabled: boolean;
  /** The line's slider, for a host dialog's first focus (the running block's split dialog). */
  lineRef?: RefObject<HTMLInputElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
  onMove: (atMs: number) => void;
  open: boolean;
}) {
  const ownLineRef = useRef<HTMLInputElement>(null);
  const lineRef = hostLineRef ?? ownLineRef;
  useEffect(() => { if (open) lineRef.current?.focus({ preventScroll: true }); }, [lineRef, open]);
  const time = (ms: number) => formatTime(new Date(ms), clock);
  const minutes = (fromMs: number, toMs: number) => formatDuration(Math.round((toMs - fromMs) / 1000));
  // Where the line sits: the slider's own position (its range is where a split may fall), so the line, the
  // grips and the pointer agree.
  const share = bounds.maxMs > bounds.minMs ? (atMs - bounds.minMs) / (bounds.maxMs - bounds.minMs) : 0.5;
  return (
    // Escape anywhere in the row closes only the row (not the editor) and returns to Split.
    <div className="calendar-compact-split" role="group" aria-label="Split this block"
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); onCancel(); } }}>
      {/* The block as a tall bar, earliest at the top as on the time grid, with the line across it and each
          half's times inside it, updating as the line moves (card G; Toggl's "Split time log"). */}
      <div className="calendar-compact-split-bar"
        style={{ ...(color ? blockStyle(color, colorName) : {}), "--split-at": String(share) } as CSSProperties}>
        {/* A half too short for its label shows it just past the line instead (Codex r2 on #596). */}
        <span aria-hidden="true" className={`calendar-compact-split-half is-first${share < SPLIT_LABEL_ROOM ? " is-beside" : ""}`}>
          {minutes(bounds.startMs, atMs)} · {time(bounds.startMs)}–{time(atMs)}
        </span>
        <span aria-hidden="true" className={`calendar-compact-split-half is-second${share > 1 - SPLIT_LABEL_ROOM ? " is-beside" : ""}`}>
          {minutes(atMs, bounds.stopMs)} · {time(atMs)}–{time(bounds.stopMs)}
        </span>
        <span aria-hidden="true" className="calendar-compact-split-mark" />
        <input
          ref={lineRef}
          aria-label="Split at"
          aria-valuetext={`${time(atMs)}: ${minutes(bounds.startMs, atMs)} then ${minutes(atMs, bounds.stopMs)}`}
          className="calendar-compact-split-line"
          disabled={disabled}
          max={bounds.maxMs}
          min={bounds.minMs}
          onChange={(event) => onMove(Number(event.currentTarget.value))}
          onKeyDown={(event) => { if (event.key === "Enter" && canConfirm) onConfirm(); }}
          step={60_000}
          type="range"
          value={atMs}
        />
      </div>
      <div className="calendar-compact-split-actions">
        <button className="ui-button ui-button-primary is-compact" disabled={disabled || !canConfirm} onClick={onConfirm} type="button">Split at {time(atMs)}</button>
        <button className="ui-button ui-button-ghost is-compact" disabled={disabled} onClick={onCancel} type="button">Keep as one</button>
      </div>
    </div>
  );
}
