import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sheet = readFileSync(new URL("./ActiveTimerEditSheet.tsx", import.meta.url), "utf8");
const dashboard = readFileSync(new URL("./DayframeDashboard.tsx", import.meta.url), "utf8");

// Blocks parity step 4a: the prototype's sheet head and action row (design/blocks/ios.html openEntrySheet).
describe("time-entry sheet head and actions", () => {
  it("heads every sheet with an eyebrow, a title and Done", () => {
    expect(sheet).toContain('const headEyebrow = isRunningMode ? "RECORDING" : isAddMode ? "ADD PAST TIME" : formatSheetDay(new Date(entry?.startedAt ?? draftStartMs));');
    expect(sheet).toContain('const headTitle = isRunningMode ? "Running block" : isAddMode ? "New block" : "Edit block";');
    expect(sheet).not.toContain("timeEntryHero");
  });

  it("pins Delete and Start again in the same footer as Discard and Stop", () => {
    const start = sheet.indexOf(`testID="time-entry-sheet-actions"`);
    const actions = sheet.slice(start, sheet.indexOf("<HistoricalSuggestionsOverlay", start));
    expect(actions.indexOf('testID="time-entry-sheet-delete"')).toBeLessThan(actions.indexOf('testID="time-entry-sheet-stop"'));
    expect(actions).toContain('testID="time-entry-sheet-start-again"');
    expect(start).toBeGreaterThan(sheet.indexOf("</EntryFormViewport>"));
    expect(sheet).toContain("insets.bottom + 12");
    const menu = sheet.slice(sheet.indexOf('testID="time-entry-actions-options"'), sheet.indexOf("<EntryFormViewport"));
    expect(menu).toContain('testID="time-entry-split"');
    expect(menu).toContain('testID="time-entry-duplicate"');
    expect(menu).not.toContain('testID="time-entry-sheet-start-again"');
    expect(menu).not.toContain('testID="time-entry-sheet-delete"');
    expect(sheet).toContain('accessibilityLabel="Block actions"');
    expect(sheet).toContain("const canStartAgain = !isRunningMode && !isAddMode && Boolean(onStartAgain) && Boolean(onSave);");
  });

  it("saves a stopped block's edits before starting it again, with the saved values", () => {
    const startAgain = sheet.slice(sheet.indexOf("function startAgainFromSheet()"), sheet.indexOf("async function stopFromSheet()"));
    expect(startAgain).toContain("void saveChanges((patch) => onStartAgain({");
    const save = sheet.slice(sheet.indexOf("async function saveChanges("), sheet.indexOf("function startAgainFromSheet()"));
    expect(save).toMatch(/if \(accepted && ok\) \{\s*requestCoordinatedDismiss\(\{ bypassDiscardConfirmation: true \}\);\s*afterSave\?\.\(\{ \.\.\.patch, \.\.\.details \}\);/);
    // Done never hands its press event to saveChanges as a callback.
    expect(sheet).not.toContain("onPress={saveChanges}");
    // The Dashboard starts it only once the sheet has left (a second sheet over one still on screen
    // is refused by iOS), and starts a bare block directly, without the blank-timer editor.
    expect(dashboard).toMatch(/onStartAgain=\{\(values\) => \{[\s\S]*?pendingStartAgain\.current = values;\s*\}\}/);
    const exit = dashboard.slice(dashboard.indexOf("function completeCalendarEntryExit("), dashboard.indexOf("function startAgainFromSheet("));
    expect(exit).toMatch(/setCalendarEditEntry\(null\);\s*const startAgain = pendingStartAgain\.current;\s*pendingStartAgain\.current = null;\s*if \(startAgain\) startAgainFromSheet\(startAgain\);/);
    const start = dashboard.slice(dashboard.indexOf("function startAgainFromSheet("), dashboard.indexOf("function nextTimerMutationVersion("));
    expect(start).toMatch(/if \(categoryId \|\| description\) \{\s*startFromToday\(categoryId, description, tagNames\);/);
    expect(start).toContain('void startTaskWith({ categoryId: null, description: "", startedAt: null, tagNames })');
    // A stale request never fires: a new completed-entry sheet and logout both clear it.
    const present = dashboard.slice(dashboard.indexOf("function presentCompletedEntry("), dashboard.indexOf("function completeActiveEditorExit("));
    expect(present).toContain("pendingStartAgain.current = null;");
    expect(dashboard.slice(dashboard.indexOf("const transitionToSignedOut = useCallback("), dashboard.indexOf("const syncQueuedEvents = useCallback("))).toContain("pendingStartAgain.current = null;");
  });
});

// Blocks parity step 4b: wrapped activity chips and the All-activities picker.
describe("time-entry sheet activity chips", () => {
  it("wraps the chosen, pinned and recent activities, fewer on short screens and large text", () => {
    expect(sheet).toContain("const ACTIVITY_CHIP_LIMIT_BY_DENSITY = { regular: 7, compact: 5, condensed: 3 } as const;");
    // The order is anchored when the sheet opens (and after a suggestion or a picker pick), never on
    // a chip tap, so the chip under the finger never moves.
    expect(sheet).toContain("activityChips(categories, chipAnchorId, recentActivities, ACTIVITY_CHIP_LIMIT_BY_DENSITY[chipDensity])");
    expect(sheet).toMatch(/setSelectedCategoryId\(snapshot\.categoryId\);\s*setChipAnchorId\(snapshot\.categoryId\);/);
    expect(sheet).toMatch(/onPick=\{\(activityId\) => \{\s*setSelectedCategoryId\(activityId\);\s*setChipAnchorId\(activityId\);/);
    // A two-row budget (one when condensed): every candidate is measured in a hidden row and the
    // visible row shows the most leading chips that fit with All activities (the chosen one stays).
    expect(sheet).toContain("const ACTIVITY_CHIP_ROWS_BY_DENSITY = { regular: 2, compact: 2, condensed: 1 } as const;");
    expect(sheet).toMatch(/const count = chipsThatFit\(\{[\s\S]*?keepFirst: chipCandidates\[0\]\?\.id === chipAnchorId,[\s\S]*?maxRows: chipRowBudget,/);
    expect(sheet).toContain("onLayout={(event) => recordChipWidth(category.id, event.nativeEvent.layout.width)}");
    // Tapping the chosen activity again clears it; there is no separate "No activity" chip.
    expect(sheet).toContain("setSelectedCategoryId((current) => (current === category.id ? null : category.id));");
    expect(sheet).not.toContain('"time-entry-category-clear"');
  });

  it("opens the picker from All activities and creates activities through the Dashboard", () => {
    expect(sheet).toMatch(/testID="time-entry-category-all"/);
    expect(sheet).toMatch(/<ActivityPickerSheet[\s\S]*?onCreate=\{onCreateActivity\}[\s\S]*?onPick=\{\(activityId\) => \{/);
    expect(dashboard.match(/onCreateActivity=\{createSheetActivity\}/g)).toHaveLength(3);
    const create = dashboard.slice(dashboard.indexOf("async function createSheetActivity("), dashboard.indexOf("async function createTimerSheetTag("));
    expect(create).toContain("const response = await createCategory(name, icon ? { icon } : {});");
    expect(create).toContain("return { id: response.category.id };");
    // A name taken elsewhere shows the server's message and refreshes so it appears in the list.
    expect(create).toMatch(/if \(error instanceof ActivityNameTakenError\) \{\s*\/\/[^\n]*\n\s*void load\(\);/);
  });
});

// Audit fix A11a (UIA-050, UIA-052, UIA-006).
describe("time-entry sheet polish (A11a)", () => {
  const head = readFileSync(new URL("./blocks/BlocksSheetHead.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../lib/mobileTheme.ts", import.meta.url), "utf8");

  it("uses the one shared sheet head, keeping the native QA identifiers", () => {
    expect(sheet).toContain("<BlocksSheetHead");
    expect(sheet).toContain('eyebrowTestID="time-entry-sheet-elapsed"');
    expect(sheet).toContain('textTestID="time-entry-sheet-hero"');
    expect(sheet).toContain('testID: "time-entry-sheet-done"');
    expect(head).toMatch(/title: \{[^}]*fontSize: 17, fontWeight: "700"/);
    expect(head).toMatch(/pill: \{[^}]*minHeight: 44/);
  });

  it("puts the tag row under Activity, as a filled chip with the add glyph (UIA-050)", () => {
    const activity = sheet.indexOf('testID="time-entry-activity-chips"');
    const tags = sheet.indexOf('testID="time-entry-description-obscured-footer"');
    const times = sheet.indexOf("styles.activeEditTimeGroups,");
    expect(sheet.indexOf('testID="time-entry-description"')).toBeLessThan(activity);
    expect(activity).toBeLessThan(tags);
    expect(tags).toBeLessThan(times);
    const add = sheet.slice(sheet.indexOf('accessibilityLabel="Add a tag"'), sheet.indexOf('testID="time-entry-tag-add"') + 400);
    expect(add).not.toContain("borderWidth");
    expect(add).toContain("{ backgroundColor: theme.surfaceMuted }");
    expect(add).toContain("glyph={DAYFRAME_APP_ICONS.add}");
    expect(sheet).not.toContain(">+ Tag<");
    expect(theme).toMatch(/activeEditDescriptionInput: \{[^}]*backgroundColor: theme\.mode === "dark" \? theme\.surfaceInset : theme\.surfaceMuted,[^}]*fontSize: 20,[^}]*fontWeight: "600"/);
  });

  it("offers a coral Add block next to Discard when adding past time (UIA-052)", () => {
    const start = sheet.indexOf('testID="time-entry-sheet-actions"');
    const actions = sheet.slice(start, sheet.indexOf("<HistoricalSuggestionsOverlay", start));
    expect(actions).toContain("{isAddMode && onSave ? (");
    expect(actions.indexOf('testID="time-entry-sheet-delete"')).toBeLessThan(actions.indexOf('testID="time-entry-sheet-add"'));
    const add = actions.slice(actions.indexOf("{isAddMode && onSave ? ("), actions.indexOf('testID="time-entry-sheet-add"'));
    expect(add).toContain('accessibilityLabel="Add block"');
    expect(add).toContain("void saveChanges();");
    expect(add).toContain("theme.accent");
    expect(add).not.toContain("ActivityIndicator");
  });
});
