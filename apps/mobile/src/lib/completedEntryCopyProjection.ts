import { splitBounds } from "@dayframe/shared";
import type { MobileBootstrap, MobileTimeEntry } from "./api";
import type { PendingCompletedEntryCopy } from "./timeEntryOutbox";
import {
  mobileTimeEntryById, optimisticDeleteTimeEntry, optimisticPatchTimeEntry, optimisticRestoreTimeEntries
} from "./timerPresentation";

const DAY_MS = 86_400_000;

type EntryWindow = { from: number; until: number };

function overlaps(windows: EntryWindow[], start: number, end: number) {
  return windows.some(({ from, until }) => start < until && end > from);
}

function completedEntryWindows(data: MobileBootstrap) {
  const range = data.dateRange;
  const day = range ? [{ from: Date.parse(range.dayStart), until: Date.parse(range.dayEnd) }] : [];
  const week = range ? [{ from: Date.parse(range.weekStart), until: Date.parse(range.weekEnd) }] : [];
  const history = day.map(({ from, until }) => ({ from: from - ((data.historyDays ?? 60) - 1) * DAY_MS, until }));
  if (data.calendarArchive) {
    history.push({ from: Date.parse(data.calendarArchive.start), until: Date.parse(data.calendarArchive.end) });
  }
  return { day, week, history };
}

export function projectCompletedEntryCopy(
  data: MobileBootstrap,
  entryId: string,
  copy: PendingCompletedEntryCopy,
  { linkedSource, removedOnServer, acknowledged }: {
    linkedSource?: MobileTimeEntry; removedOnServer?: boolean; acknowledged?: boolean;
  } = {}
) {
  if (removedOnServer && mobileTimeEntryById(data, copy.copyId)) {
    data = optimisticDeleteTimeEntry(data, copy.copyId) ?? data;
  }
  if (removedOnServer && copy.action.kind === "duplicate") return data;
  if (removedOnServer) data = setPendingCompletedCopy(data, entryId, false);
  // A fresh bootstrap may already have the copy, or the original may have changed.
  // Duplicate advances the original's version as well, so a deleted copy stays deleted.
  const original = mobileTimeEntryById(data, entryId) ?? linkedSource;
  const expected = Date.parse(copy.expectedUpdatedAt);
  const canonicalCopy = mobileTimeEntryById(data, copy.copyId);
  const newerSource = (entry: MobileTimeEntry) =>
    entry.id === entryId && Date.parse(entry.updatedAt ?? "") > expected;
  const hasNewerSource = (data.activeEntry && newerSource(data.activeEntry)) ||
    [data.entries, data.historyEntries, data.dayEntries, data.weekEntries].some((entries) => entries?.some(newerSource));
  // Bootstrap lists are separate reads. A copy or newer source in one list does not
  // establish the version of the original in every other list.
  if (hasNewerSource || canonicalCopy?.updatedAt) {
    return copy.action.kind === "split" ? fenceMixedSplitRead(data, entryId, expected) : data;
  }
  if (!original?.stoppedAt || !original.updatedAt ||
      Date.parse(original.updatedAt) !== expected || canonicalCopy) {
    return acknowledged && copy.action.kind === "split" ? fenceMixedSplitRead(data, entryId, expected) : data;
  }

  const startMs = Date.parse(original.startedAt);
  const endMs = Date.parse(original.stoppedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return data;
  let copyStart = endMs;
  let copyEnd = endMs + (endMs - startMs);
  let projected = data;
  if (copy.action.kind === "split") {
    copyStart = Date.parse(copy.action.splitAt);
    const bounds = splitBounds(original);
    if (!bounds || !Number.isFinite(copyStart) || copyStart < bounds.minMs || copyStart > bounds.maxMs) {
      return acknowledged ? fenceMixedSplitRead(data, entryId, expected) : data;
    }
    copyEnd = endMs;
    projected = optimisticPatchTimeEntry(data, entryId, { stoppedAt: copy.action.splitAt }) ?? data;
    if (!removedOnServer) projected = setPendingCompletedCopy(projected, entryId, true);
  }

  const entry: MobileTimeEntry = {
    ...original,
    id: copy.copyId,
    startedAt: new Date(copyStart).toISOString(),
    stoppedAt: new Date(copyEnd).toISOString(),
    durationSeconds: Math.round((copyEnd - copyStart) / 1000),
    source: "manual_app",
    confidence: "high",
    reviewStatus: "confirmed",
    updatedAt: undefined,
    pendingCompletedCopy: true,
    confirmedInReview: undefined,
    ownerAuthoredInReview: undefined,
    locationGroup: undefined,
    automaticMoveEventId: undefined
  };
  const windows = completedEntryWindows(projected);
  function inRange(entries: MobileTimeEntry[] | undefined, scope: EntryWindow[]) {
    if (!entries) return entries;
    const containsCopy = scope.length ? overlaps(scope, copyStart, copyEnd) : entries.some((candidate) => candidate.id === entryId);
    const shortened = copy.action.kind === "split" && scope.length && !overlaps(scope, startMs, copyStart)
      ? entries.filter((candidate) => candidate.id !== entryId)
      : entries;
    return containsCopy && !removedOnServer ? insertCompletedEntry(shortened, entry) : shortened;
  }
  return {
    ...projected,
    entries: removedOnServer ? projected.entries : insertCompletedEntry(projected.entries, entry),
    historyEntries: inRange(projected.historyEntries, windows.history),
    dayEntries: inRange(projected.dayEntries, windows.day),
    weekEntries: inRange(projected.weekEntries, windows.week)
  };
}

function fenceMixedSplitRead(data: MobileBootstrap, entryId: string, expected: number) {
  const isStale = (entry: MobileTimeEntry) => entry.id === entryId && !entry.pendingCompletedCopy &&
    (!entry.updatedAt || Date.parse(entry.updatedAt) <= expected);
  const fence = (items: MobileTimeEntry[] | undefined) => {
    if (!items?.some(isStale)) return items;
    return items.map((entry) => isStale(entry) ? { ...entry, pendingCompletedCopy: true as const } : entry);
  };
  const entries = fence(data.entries) ?? data.entries;
  const historyEntries = fence(data.historyEntries);
  const dayEntries = fence(data.dayEntries);
  const weekEntries = fence(data.weekEntries);
  if (entries === data.entries && historyEntries === data.historyEntries &&
      dayEntries === data.dayEntries && weekEntries === data.weekEntries) return data;
  return { ...data, entries, historyEntries, dayEntries, weekEntries };
}

function setPendingCompletedCopy(data: MobileBootstrap, entryId: string, pending: boolean) {
  const entry = mobileTimeEntryById(data, entryId);
  if (!entry || Boolean(entry.pendingCompletedCopy) === pending) return data;
  const mark = (items: MobileTimeEntry[] | undefined) => items?.map((item) =>
    item.id === entryId ? { ...item, pendingCompletedCopy: pending ? true as const : undefined } : item
  );
  return {
    ...data,
    entries: mark(data.entries) ?? data.entries,
    historyEntries: mark(data.historyEntries),
    dayEntries: mark(data.dayEntries),
    weekEntries: mark(data.weekEntries)
  };
}

function insertCompletedEntry(entries: MobileTimeEntry[], entry: MobileTimeEntry) {
  if (entries.some((candidate) => candidate.id === entry.id)) return entries;
  const next = entries.findIndex((candidate) =>
    candidate.startedAt < entry.startedAt ||
    (candidate.startedAt === entry.startedAt && candidate.id < entry.id)
  );
  return next < 0 ? [...entries, entry] : [...entries.slice(0, next), entry, ...entries.slice(next)];
}

function restoreCompletedEntryRanges(data: MobileBootstrap, entry: MobileTimeEntry) {
  if (!entry.stoppedAt) return data;
  const start = Date.parse(entry.startedAt);
  const end = Date.parse(entry.stoppedAt);
  const windows = completedEntryWindows(data);
  const put = (items: MobileTimeEntry[] | undefined, scope: EntryWindow[]) =>
    items && overlaps(scope, start, end) ? insertCompletedEntry(items, entry) : items;
  return {
    ...data,
    historyEntries: put(data.historyEntries, windows.history),
    dayEntries: put(data.dayEntries, windows.day),
    weekEntries: put(data.weekEntries, windows.week)
  };
}

/** Roll back just this provisional copy and its split end, even when a fresh read is unavailable. */
export function rollbackRejectedCompletedCopy(
  data: MobileBootstrap,
  baseline: MobileBootstrap | null,
  entryId: string,
  copy: PendingCompletedEntryCopy,
  originalDeletedLocally: boolean
) {
  const provisional = mobileTimeEntryById(data, copy.copyId);
  const wasProvisional = provisional !== null && !provisional.updatedAt;
  let next = wasProvisional ? optimisticDeleteTimeEntry(data, copy.copyId) ?? data : data;
  if (copy.action.kind !== "split" || originalDeletedLocally) return next;
  const shown = mobileTimeEntryById(next, entryId);
  const matchesVersion = (entry: MobileTimeEntry) =>
    Date.parse(entry.updatedAt ?? "") === Date.parse(copy.expectedUpdatedAt);
  if (shown && (!matchesVersion(shown) || shown.stoppedAt !== copy.action.splitAt)) return next;
  if (!shown && !wasProvisional) return next;
  const scopedBaseline = baseline && data.user.id === baseline.user.id && data.workspace.id === baseline.workspace.id
    ? baseline : null;
  const saved = scopedBaseline ? mobileTimeEntryById(scopedBaseline, entryId) : null;
  const matchingSaved = saved && matchesVersion(saved) ? saved : null;
  const previousEnd = matchingSaved?.stoppedAt ?? copy.originalStoppedAt;
  if (!previousEnd) return next;
  next = optimisticPatchTimeEntry(next, entryId, { stoppedAt: previousEnd }) ?? next;
  next = setPendingCompletedCopy(next, entryId, false);
  if (scopedBaseline && matchingSaved && data.dateRange?.selectedDate === scopedBaseline.dateRange?.selectedDate &&
      data.calendarArchive?.start === scopedBaseline.calendarArchive?.start &&
      data.calendarArchive?.end === scopedBaseline.calendarArchive?.end) {
    // A split exactly at a day boundary can remove the first half from that day's collection.
    const restored = mobileTimeEntryById(next, entryId);
    const preserveNewDrafts = (items: MobileTimeEntry[] | undefined) =>
      items?.map((item) => item.id === entryId && restored ? restored : item);
    next = optimisticRestoreTimeEntries(next, {
      ...scopedBaseline,
      entries: preserveNewDrafts(scopedBaseline.entries) ?? scopedBaseline.entries,
      historyEntries: preserveNewDrafts(scopedBaseline.historyEntries),
      dayEntries: preserveNewDrafts(scopedBaseline.dayEntries),
      weekEntries: preserveNewDrafts(scopedBaseline.weekEntries)
    }, [entryId]) ?? next;
  } else {
    const restored = mobileTimeEntryById(next, entryId) ?? matchingSaved;
    if (restored) next = restoreCompletedEntryRanges(next, restored);
  }
  return next;
}
