import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function source(relativePath: string) {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

const shell = source("./AppShell.tsx");
const today = source("./today/TodayView.tsx");
const timeline = source("./TimeReviewViews.tsx");
const timer = source("./PersistentTimerBar.tsx");
const categoryPicker = source("./CategoryPicker.tsx");
const inlineTags = source("./InlineTagInput.tsx");
const entries = source("./EntriesTable.tsx");
const entriesRedirect = source("../app/entries/page.tsx");
const automationRedirect = source("../app/automation/page.tsx");
const styles = source("../app/globals.css");

describe("persistent block shell contract", () => {
  it("mounts one block owner in the persistent shell and none in either page", () => {
    expect(shell.match(/<PersistentTimerBar/g)).toHaveLength(1);
    expect(shell).toContain("<AppShellRuntimeProvider>");
    expect(today).not.toContain("CurrentTimerPanel");
    expect(today).not.toContain("<PersistentTimerBar");
    expect(timeline).not.toContain("CurrentTimerPanel");
  });

  it("routes Shift+Space and list Continue through the shared owner", () => {
    expect(shell).toContain("void toggleTimer()");
    expect(entries).toContain("await startEntryAgain(entry, owner)");
    expect(entries).not.toContain("await startTimer(");
    expect(entries).not.toContain('mode: "start"');
  });

  it("keeps the Blocks command bar on one track: activity, description, time, action, secondary", () => {
    expect(styles).toMatch(/\.df-cmd \{[^}]*grid-template-areas: "activity description time action secondary";/s);
    expect(styles).toMatch(/\.df-cmd-activity \{[^}]*width: var\(--web-control-height\);[^}]*height: var\(--web-control-height\);/s);
    expect(styles).toMatch(/\.df-cmd-go \{[^}]*height: var\(--web-control-height\);[^}]*background: var\(--accent\);/s);
    expect(styles).toMatch(/\.df-cmd-time \{[^}]*grid-area: time;/s);
    expect(styles).toMatch(/\.df-cmd-secondary \{[^}]*grid-area: secondary;/s);
    expect(styles).toMatch(/\.df-cmd-icon\.ui-icon-button \{[^}]*width: var\(--web-control-height\);[^}]*height: var\(--web-control-height\);/s);
    expect(styles).not.toContain(".swiss-entrybar-actions");
    expect(timer).toContain('label="More block actions"');
    expect(timer).toContain("Discard running block");
    // Discard goes through the Undo-able path (WUI-008), which deletes and offers Undo.
    expect(timer).toContain("void discardRunningBlock()");
    expect(timer).toContain("const outcome = await deleteActiveTimer();");
  });

  it("keeps tags inside the block compound control and exposes the row to assistive technology", () => {
    const compoundControl = inlineTags.slice(
      inlineTags.indexOf('className="ui-compound-control inline-tag-input-anchor"'),
      inlineTags.indexOf('<span className="sr-only"')
    );

    // The Tags button is one element placed before or after the field (`tagButtonFirst`), always inside it.
    expect(inlineTags).toMatch(/const tagButton = \(\s*<button[\s\S]*?className=\{`inline-tag-picker-trigger/);
    expect(compoundControl).toContain("{tagButtonFirst ? tagButton : null}");
    expect(compoundControl).toContain("{tagButtonFirst ? null : tagButton}");
    expect(timer).toContain('className="sr-only swiss-timer-description-label"');
    expect(timer).toContain('ariaLabelledBy="persistent-timer-category-label"');
    expect(categoryPicker).toContain("aria-labelledby={ariaLabelledBy}");
    expect(timer).toContain('aria-label="Nothing is recording. Elapsed time 00:00."');
    expect(timer).toContain('aria-label={active ? (isStopPending ? "Stopping…" : "Stop recording") : parsedCommand?.durationSeconds ? `${goLabel} ending now` : "Start a block"}');
    // Stop is never disabled by a save in flight; the runtime's gate makes it wait (stability audit WEB-UI-10).
    const goButton = timer.slice(timer.indexOf('className={`df-cmd-go${active ? " is-stop" : ""}'));
    const goButtonProps = goButton.slice(0, goButton.indexOf("onClick="));
    expect(goButtonProps).not.toMatch(/disabled=/);
    // Busy only while a Stop waits for a save (Codex r1 on #539), never because a save is running.
    expect(goButtonProps).toContain("aria-busy={(Boolean(active) && isStopPending) || undefined}");
    expect(goButtonProps).not.toContain("isTimerBusy");
    expect(inlineTags).toContain("selectedTagNames.map");
    expect(inlineTags).toContain("#${tagName}, remove tag");
    expect(compoundControl).toContain('className="inline-selected-tags"');
    expect(compoundControl).toContain('className="inline-selected-tag-overflow"');
  });

  it("draws quick start as quiet pills with the activity's colour tile, and the clock in the system font (UI review B, A)", () => {
    expect(styles).toMatch(/\.df-quick-button\.df-block \{[^}]*background: var\(--surface-muted\);[^}]*color: var\(--text-primary\);/s);
    expect(styles).toMatch(/\.df-quick-button svg\[data-glyph\] \{[^}]*background: var\(--block\);[^}]*color: var\(--on-block\);/s);
    // The number keeps its space and fades in, so nothing moves (Codex r1 on #629).
    expect(styles).toMatch(/\.df-quick-button kbd \{[^}]*display: grid;[^}]*opacity: 0;[^}]*color: var\(--text-primary\);/s);
    expect(styles).toMatch(/\.df-quick:is\(:hover, :focus-within\) \.df-quick-button kbd \{[^}]*opacity: 1;/s);
    expect(styles).toMatch(/\.df-quick-button\.df-block\.is-recording \{[^}]*box-shadow: inset 0 0 0 1\.5px var\(--text-primary\);/s);
    expect(styles).toMatch(/\.df-cmd-clock \{[^}]*font-family: -apple-system[^}]*font-size: 22px;[^}]*font-weight: var\(--fw-strong\);/s);
    expect(timer).toContain('onToday ? "is-today" : ""');
    // The phone row keeps the description typeable (Codex r2 on #629).
    expect(styles).toMatch(/\.df-cmd-wrap \.df-cmd \{[^}]*grid-template-columns: auto minmax\(56px, 1fr\) minmax\(0, auto\) auto auto;/);
    expect(styles).toMatch(/\.df-cmd-wrap:has\(\.inline-tag-description-input:focus\) \.df-cmd-idle \{[^}]*display: none;/);
  });

  it("keeps compact overlays and the block row usable at phone widths", () => {
    expect(styles).toMatch(/@media \(max-width: 860px\)[\s\S]*\.df-cmd \{[^}]*"activity description action secondary"[^}]*"time time time time";/);
    // UI review (owner 29 Oct 2026): a running block is one row on phones; quick start shows on Today
    // only, as 36 px pills with a 44 px hit area.
    expect(styles).toMatch(/@media \(max-width: 860px\)[\s\S]*\.df-cmd-wrap \.df-cmd \{[^}]*"activity description time action secondary";/);
    expect(styles).toMatch(/@media \(max-width: 860px\)[\s\S]*\.df-cmd-idle \.df-cmd-clock\.is-idle \{[^}]*display: none;/);
    expect(styles).toMatch(/@media \(any-pointer: coarse\) \{\s*\.df-quick \{\s*gap: 8px;/);
    expect(styles).toMatch(/@media \(max-width: 860px\)[\s\S]*\.df-cmd-wrap:not\(\.is-today\) \.df-quick \{[^}]*display: none;/);
    expect(styles).toMatch(/@media \(max-width: 860px\)[\s\S]*\.df-quick-button \{[^}]*min-height: 36px;/);
    expect(styles).toMatch(/@media \(max-width: 860px\)[\s\S]*\.df-quick-button::before \{[^}]*inset: -4px 0;/);
    expect(styles).toMatch(/\.swiss-category-menu \{[^}]*max-width: calc\(100vw - 24px\);[^}]*max-height: min\(232px, calc\(100dvh - 96px\)\);/s);
    expect(styles).toMatch(/\.swiss-category-trigger \{[^}]*width: 100%;[^}]*min-width: 0;/s);
    expect(styles).toMatch(/\.swiss-category-trigger-value \{[^}]*flex: 1 1 auto;[^}]*min-width: 0;[^}]*overflow: hidden;/s);
    expect(styles).toMatch(/\.swiss-category-trigger-value span:last-child \{[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/s);
    expect(styles).toMatch(/\.swiss-category-trigger > svg \{[^}]*flex: 0 0 auto;/s);
  });

  it("opens Add time as the shared New block editor and keeps the duplicate list form gone (WUI-025)", () => {
    const manual = timer.slice(timer.indexOf("function ManualEntryEditor"));
    expect(manual).toContain("<TimeEntryQuickCreateModal");
    expect(manual).toContain("onCreateCategory={onCreateCategory}");
    expect(manual).toContain("taskSuggestions={data.taskSuggestions}");
    // Add time's own rules stay on save: nothing after today (D2) and a valid manual window.
    expect(manual).toContain("Add time can't go past today.");
    expect(manual).toContain("validateManualTimeEntryWindow(");
    expect(timer).not.toContain("function ManualEntryDialog");
    expect(timer).not.toContain("DayframeDateTimePicker");
    expect(timer).not.toContain('title="Add Time"');
    expect(entries).not.toContain("submitManual");
    expect(entries).not.toContain("Add manual entry");
  });

  it("keeps the normal list to ordinary tracking fields", () => {
    expect(entries).toContain(">Block<");
    expect(entries).not.toContain(">Source<");
    expect(entries).not.toContain(">Confidence<");
    expect(entries).not.toContain(">Review<");
  });

  it("preserves the approved compatibility redirects", () => {
    expect(entriesRedirect).toContain('redirect("/timeline?view=list")');
    expect(automationRedirect).toContain('redirect("/places")');
  });
});
