import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function source(path: string) {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
}

const entries = source("./EntriesTable.tsx");
const deleteHook = source("./useTimelineDeleteUndo.ts");
const timer = source("./PersistentTimerBar.tsx");
const settings = source("./SettingsForms.tsx");
const goals = source("./GoalSettings.tsx");
const styles = source("../app/globals.css");

describe("grouped Timeline and Settings follow-up contracts", () => {
  it("groups, expands, restarts and highlights exact Timeline occurrences", () => {
    expect(entries).toContain("groupTimelineEntries");
    expect(entries).toContain('searchParams.get("entry")');
    expect(entries).toContain("timeline-group-count");
    expect(entries).toContain("startEntryAgain(entry, owner)");
    expect(entries).toContain("timeline-entry-highlight");
    expect(entries).toContain(">Block<");
    expect(entries.indexOf(">Block<")).toBeLessThan(entries.indexOf(">Time<"));
    expect(entries).not.toContain(">Activity<");
    expect(entries).toContain("<ListBlockMark");
    expect(entries).toContain("{timeEntryTitle(entry)}");
    // Calendar v3 (owner choice A): the second line is the place (pin or route) or the tags; the block mark
    // carries the activity.
    expect(entries).toContain("<ListSecondaryLine entry={entry} />");
    expect(entries).not.toContain("{timeEntryCategoryLabel(entry)}");
    expect(entries).not.toContain("ChevronDown");
    expect(entries).toContain('colSpan={4}');
    // Actions are direct icon buttons now, as on Today: Start again, Edit (the latest occurrence for a
    // group) and Delete (the whole group for a group), with labels saying which.
    expect(entries).toContain('glyph="rotate-ccw"');
    expect(entries).toContain("`Edit the latest ${timeEntryTitle(entry)}`");
    expect(entries).toContain("`Delete all ${group.entries.length} ${timeEntryTitle(entry)} blocks`");
    expect(entries).toContain("onDeleteEntries(isGrouped ? group.entries : [entry])");
    expect(entries).toContain("onDeleteEntries(isGrouped ? group.entries : [entry])");
    expect(entries).toContain("onDeleteEntries([occurrence])");
    expect(deleteHook).toContain('clientFetch("/api/time-entries/batch-delete"');
  });

  it("keeps exact-entry quick editing and saves aggregate descriptions as one atomic group", () => {
    expect(entries).toContain("createTimelineInlineEditDraft");
    expect(entries).toContain("buildTimelineInlineSavePlan");
    expect(entries).toContain("updateTimelineInlineDescription");
    expect(entries).toContain("updateTimelineInlineTime");
    expect(entries).toContain("onDoubleClick");
    expect(entries).toContain("renderInlineDescription(entry, groupEditTarget)");
    expect(entries).toContain("renderInlineDescription(occurrence)");
    expect(entries).toContain('clientFetch("/api/time-entries/batch-description"');
    expect(entries).toContain('kind: "group"');
    expect(entries).toContain("current.target.entryIds");
    expect(entries).toContain("setOptimisticDescriptions");
    expect(entries).toContain("timelineEntryGroupKey");
    expect(entries).toContain('data-tip="Double-click to edit the latest occurrence"');
  });

  it("offers the previous stop in the running start editor", () => {
    expect(timer).toContain("Set to last stop time");
    expect(timer).toContain("lastStoppedAt");
  });

  it("keeps settings actions uniform and password changes available in provider mode", () => {
    // Goals are steppers that save on change (UIA-309): no Save button.
    expect(goals).toContain("<GoalStepper");
    expect(goals).not.toContain('type="submit"');
    expect(settings).toContain('authMode === "local" || authMode === "provider"');
    // Shell navigation keeps the shared neutral link focus ring rather than its own.
    expect(styles).not.toMatch(/\.df-(nav|tabbar|library-tabs) a:focus-visible/);
  });
});
