// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BootstrapData, TimeEntryRow } from "@/lib/queries";
import { timerDraftEditedFields, timerDraftForEntry, type TimerDraft } from "@/lib/timer-runtime";

// The command timer's "@" Activities list (owner feedback, 12 Oct 2026): "@" + letters offers
// the activities like "#" offers tags; choosing one sets the block's activity and the "@query"
// leaves the description. Recording, it switches the running block's activity in place.

let runtime: Record<string, unknown>;

vi.mock("@/components/AppShellRuntime", () => ({
  useAppShellRuntime: () => runtime
}));

const { COMMAND_PLACEHOLDER, PersistentTimerBar } = await import("./PersistentTimerBar");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

type Spies = ReturnType<typeof spies>;

function spies() {
  return {
    createManualEntry: vi.fn().mockResolvedValue({ ok: true }),
    setTimerDraft: vi.fn(),
    startTimer: vi.fn().mockResolvedValue({ ok: true }),
    stopTimer: vi.fn().mockResolvedValue({ ok: true }),
    updateActiveDetails: vi.fn().mockResolvedValue({ ok: true })
  };
}

/** The bar with a real draft, as the shell runtime keeps it. */
const ACTIVITIES = [
  { id: "focus", name: "Focus", color: "mint", isPinned: true },
  { id: "write", name: "Writing", color: "blue", isPinned: true }
];

function renderBar({ activeEntry = null, categories = ACTIVITIES, description = "" }: {
  activeEntry?: TimeEntryRow | null;
  categories?: typeof ACTIVITIES;
  description?: string;
} = {}) {
  const calls = spies();
  const data = {
    user: { id: "user" },
    workspace: { id: "workspace" },
    activeEntry,
    categories,
    categoryUsage: [],
    dateRange: { selectedDate: "2026-08-14" },
    entries: activeEntry ? [activeEntry] : [],
    tags: [{ id: "deep-work", name: "Deep work", normalizedName: "deep work", usageCount: 2 }],
    taskSuggestions: [{
      key: "write-proposal",
      description: "Write proposal",
      categoryId: "write",
      categoryName: "Writing",
      categoryColor: "blue",
      tagNames: ["Deep work"]
    }]
  } as unknown as BootstrapData;

  function Harness() {
    const [timerDraft, setDraft] = useState<TimerDraft>({
      categoryId: activeEntry?.categoryId ?? "",
      description: description || activeEntry?.description || "",
      tagNames: []
    });
    runtime = {
      clearTimerError: vi.fn(),
      closeManualEntry: vi.fn(),
      createCategory: vi.fn().mockResolvedValue({ ok: true }),
      createManualEntry: calls.createManualEntry,
      deleteActiveTimer: vi.fn().mockResolvedValue({ ok: true }),
      isManualEntryOpen: false,
      isTimerBusy: false,
      openManualEntry: vi.fn(),
      setTimerDraft: (next: TimerDraft | ((current: TimerDraft) => TimerDraft)) => {
        calls.setTimerDraft(next);
        setDraft(next);
      },
      shellData: data,
      startTimer: calls.startTimer,
      stopTimer: calls.stopTimer,
      timerDraft,
      // The running block's details as loaded are this harness's base.
      timerDraftEdited: activeEntry ? timerDraftEditedFields(timerDraft, timerDraftForEntry(activeEntry)).length > 0 : false,
      timerError: null,
      updateActiveDetails: calls.updateActiveDetails,
      updateActiveStartTime: vi.fn().mockResolvedValue({ ok: true })
    };
    return <PersistentTimerBar />;
  }

  render(<Harness />);
  return { calls, input: screen.getByLabelText("Description") as HTMLInputElement };
}

function running(overrides: Partial<TimeEntryRow> = {}): TimeEntryRow {
  return {
    id: "running-entry",
    projectId: null,
    projectName: null,
    projectColor: null,
    clientName: null,
    categoryId: "focus",
    categoryName: "Focus",
    categoryColor: "mint",
    placeId: null,
    placeName: null,
    source: "manual_app",
    confidence: "high",
    reviewStatus: "confirmed",
    description: "Fix bug",
    startedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    stoppedAt: null,
    updatedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    durationSeconds: 1_200,
    tagNames: [],
    tags: [],
    ...overrides
  };
}

function activities() {
  return screen.getByRole("listbox", { name: "Activities" });
}

function optionNames(list: HTMLElement) {
  // The activity's name (a row may also show a muted "Pinned" marker beside it).
  return within(list).queryAllByRole("option").map((option) => option.querySelector(".df-flist-label")?.textContent);
}

async function typeInto(input: HTMLInputElement, text: string) {
  const user = userEvent.setup();
  await user.click(input);
  await user.keyboard("{End}");
  await user.type(input, text, { skipClick: true });
  return user;
}

describe("@ opens the Activities list", () => {
  it("opens on @, filters as you type and names the list for assistive technology", async () => {
    const { input } = renderBar();
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();

    await typeInto(input, "Plan @");
    expect(optionNames(activities())).toEqual(["Focus", "Writing"]);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-controls")).toBe(activities().id);
    // The description's Suggestions step aside while the Activities list is open.
    expect(screen.queryByRole("listbox", { name: "Suggestions" })).toBeNull();

    await userEvent.type(input, "wr", { skipClick: true });
    expect(optionNames(activities())).toEqual(["Writing"]);

    await userEvent.type(input, "zz", { skipClick: true });
    expect(optionNames(activities())).toEqual([]);
    expect(activities().textContent).toContain("No activity called “wrzz”");
  });

  it("walks the list with ↑/↓ through aria-activedescendant, focus staying in the field", async () => {
    const { input } = renderBar();
    const user = await typeInto(input, "@");
    const [focus, writing] = within(activities()).getAllByRole("option");
    expect(input.getAttribute("aria-activedescendant")).toBe(focus.id);
    expect(focus.getAttribute("aria-selected")).toBe("true");
    expect(focus.className).toContain("is-highlighted");

    await user.keyboard("{ArrowDown}");
    expect(input.getAttribute("aria-activedescendant")).toBe(writing.id);
    expect(writing.getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{ArrowDown}");
    expect(input.getAttribute("aria-activedescendant")).toBe(focus.id);
    await user.keyboard("{ArrowUp}");
    expect(input.getAttribute("aria-activedescendant")).toBe(writing.id);
    expect(document.activeElement).toBe(input);
  });

  it("Tab picks the highlighted activity without starting, and the @query leaves the text", async () => {
    const { calls, input } = renderBar();
    const user = await typeInto(input, "Plan launch @wri");
    await user.keyboard("{Tab}");

    expect(input.value).toBe("Plan launch");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    expect(screen.getByRole("button", { name: "Activity: Writing" })).not.toBeNull();
    expect(calls.startTimer).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it("a click or tap picks an activity without starting", async () => {
    const { calls, input } = renderBar();
    const user = await typeInto(input, "Plan @");
    await user.click(within(activities()).getByRole("option", { name: "Writing" }));

    expect(input.value).toBe("Plan");
    expect(screen.getByRole("button", { name: "Activity: Writing" })).not.toBeNull();
    expect(calls.startTimer).not.toHaveBeenCalled();
  });

  it("Escape closes the list and leaves the @word as typed text; the activity stays", async () => {
    const { input } = renderBar();
    const user = await typeInto(input, "Plan @wri");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.value).toBe("Plan @wri");
    expect(screen.getByRole("button", { name: "Activity: No activity" })).not.toBeNull();
    // Closed for good: the caret staying on the word does not reopen it.
    await user.keyboard("{ArrowLeft}");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
  });

  it("opens only while an @word is typed: the caret on existing text opens nothing", async () => {
    const { input } = renderBar({ description: "Discuss @writing" });
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End}");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    // Typing in it is editing it: the list opens for it.
    await user.keyboard("{Backspace}");
    expect(optionNames(activities())).toEqual(["Writing"]);
  });

  it("moving the caret out of the word closes the list, and moving back does not reopen it", async () => {
    const { input } = renderBar();
    const user = await typeInto(input, "Plan @wri");
    expect(optionNames(activities())).toEqual(["Writing"]);
    await user.keyboard("{Home}");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    await user.keyboard("{End}");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    expect(input.value).toBe("Plan @wri");
  });

  it("puts the exact name first, even after a longer pinned name", async () => {
    const { calls, input } = renderBar({
      categories: [
        { id: "focused", name: "Focused work", color: "violet", isPinned: true },
        { id: "focus", name: "Focus", color: "mint", isPinned: true }
      ]
    });
    const user = await typeInto(input, "@focus");
    expect(optionNames(activities())).toEqual(["Focus", "Focused work"]);
    await user.keyboard("{Enter}");
    expect(calls.startTimer).toHaveBeenCalledWith({ categoryId: "focus", description: "", tagNames: [] });
  });

  it("does not start pinned quick starts while typing digits or with the list open", async () => {
    const { calls, input } = renderBar();
    await typeInto(input, "@1");
    await userEvent.type(input, "{Backspace}", { skipClick: true });
    await userEvent.keyboard("2");
    expect(calls.startTimer).not.toHaveBeenCalled();
  });
});

describe("@activity + Enter", () => {
  it("idle: Enter on the list starts the block with that activity", async () => {
    const { calls, input } = renderBar();
    const user = await typeInto(input, "Plan launch @wri");
    await user.keyboard("{Enter}");

    expect(calls.startTimer).toHaveBeenCalledTimes(1);
    expect(calls.startTimer).toHaveBeenCalledWith({ categoryId: "write", description: "Plan launch", tagNames: [] });
    expect(calls.createManualEntry).not.toHaveBeenCalled();
  });

  it("idle: the activity picked from the list wins; an earlier @word stays as literal text", async () => {
    const { calls, input } = renderBar();
    const user = await typeInto(input, "Plan @foc @wri");
    await user.keyboard("{Enter}");
    expect(calls.startTimer).toHaveBeenCalledWith({ categoryId: "write", description: "Plan @foc", tagNames: [] });
  });

  it("idle: after Tab picks an activity, Start still uses it, not an earlier @word", async () => {
    const { calls, input } = renderBar();
    const user = await typeInto(input, "Plan @foc @wri");
    await user.keyboard("{Tab}");
    expect(input.value).toBe("Plan @foc");
    expect(screen.getByRole("button", { name: "Activity: Writing" })).not.toBeNull();
    await act(async () => { await user.click(screen.getByRole("button", { name: "Start a block" })); });
    expect(calls.startTimer).toHaveBeenCalledWith({ categoryId: "write", description: "Plan @foc", tagNames: [] });
  });

  it("idle: once the list closes (a space), the @word is text and Start sends it as written", async () => {
    const { calls, input } = renderBar();
    const user = await typeInto(input, "Plan @rit");
    expect(optionNames(activities())).toEqual(["Writing"]);
    await user.keyboard(" ");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    await user.keyboard("{Enter}");
    expect(calls.startTimer).toHaveBeenCalledWith({ categoryId: "", description: "Plan @rit", tagNames: [] });
  });

  it("idle: the picked activity wins and a trailing duration is still parsed", async () => {
    const { calls, input } = renderBar();
    const user = await typeInto(input, "Plan @foc 45m @wri");
    await act(async () => { await user.keyboard("{Enter}"); });
    expect(calls.createManualEntry).toHaveBeenCalledTimes(1);
    const entry = calls.createManualEntry.mock.calls[0][0];
    expect(entry).toMatchObject({ categoryId: "write", description: "Plan @foc" });
    expect(Date.parse(entry.stoppedAt) - Date.parse(entry.startedAt)).toBe(45 * 60 * 1000);
    expect(calls.startTimer).not.toHaveBeenCalled();
  });

  it("idle: a trailing duration still logs a finished block ending now; an @word left typed is text", async () => {
    const { calls, input } = renderBar();
    const user = await typeInto(input, "Plan @foc 45m");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    await act(async () => { await user.keyboard("{Enter}"); });

    expect(calls.createManualEntry).toHaveBeenCalledTimes(1);
    const entry = calls.createManualEntry.mock.calls[0][0];
    expect(entry).toMatchObject({ description: "Plan @foc" });
    expect(entry.categoryId).toBeUndefined();
    expect(Date.parse(entry.stoppedAt) - Date.parse(entry.startedAt)).toBe(45 * 60 * 1000);
    expect(calls.startTimer).not.toHaveBeenCalled();
  });

  it("recording: Enter switches the running block's activity in place, without stopping it", async () => {
    const { calls, input } = renderBar({ activeEntry: running() });
    const user = await typeInto(input, " @wri");
    await user.keyboard("{Enter}");

    expect(input.value).toBe("Fix bug");
    expect(screen.getByRole("button", { name: "Activity: Writing" })).not.toBeNull();
    // The activity block's own path: one debounced update of the running block.
    await waitFor(() => expect(calls.updateActiveDetails).toHaveBeenCalledWith({
      categoryId: "write",
      description: "Fix bug",
      tagNames: []
    }), { timeout: 2_000 });
    expectRunningBlockKept(calls);
  });

  it("recording: with the list closed, Enter switches nothing and the @word is saved as text", async () => {
    const { calls, input } = renderBar({ activeEntry: running() });
    const user = await typeInto(input, " @writing");
    // The caret leaves the word, so the list closes with the text kept.
    await user.keyboard("{Home}");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    await user.keyboard("{Enter}");

    expect(input.value).toBe("Fix bug @writing");
    expect(screen.getByRole("button", { name: "Activity: Focus" })).not.toBeNull();
    await waitFor(() => expect(calls.updateActiveDetails).toHaveBeenCalledWith({
      categoryId: "focus",
      description: "Fix bug @writing",
      tagNames: []
    }), { timeout: 2_000 });
    expect(calls.startTimer).not.toHaveBeenCalled();
    expect(calls.stopTimer).not.toHaveBeenCalled();
  });

  it("recording: choosing an activity keeps @words the saved description already had", async () => {
    const { calls, input } = renderBar({ activeEntry: running({ description: "Discuss @focus wording" }) });
    const user = await typeInto(input, " @wri");
    await user.keyboard("{Enter}");
    expect(input.value).toBe("Discuss @focus wording");
    await waitFor(() => expect(calls.updateActiveDetails).toHaveBeenCalledWith({
      categoryId: "write",
      description: "Discuss @focus wording",
      tagNames: []
    }), { timeout: 2_000 });
    expectRunningBlockKept(calls);
  });

  it("recording: Enter on a saved @word alone does not switch or remove it", async () => {
    const { calls, input } = renderBar({ activeEntry: running({ description: "Discuss @writing" }) });
    const user = userEvent.setup();
    await user.click(input);
    // The caret is not on the word, so its list is closed.
    await user.keyboard("{Home}{Enter}");
    expect(input.value).toBe("Discuss @writing");
    expect(screen.getByRole("button", { name: "Activity: Focus" })).not.toBeNull();
    expect(calls.updateActiveDetails).not.toHaveBeenCalled();
  });

  it("recording: choosing from the list switches too", async () => {
    const { calls, input } = renderBar({ activeEntry: running() });
    const user = await typeInto(input, " @");
    await user.click(within(activities()).getByRole("option", { name: "Writing" }));
    await waitFor(() => expect(calls.updateActiveDetails).toHaveBeenCalledWith(
      expect.objectContaining({ categoryId: "write", description: "Fix bug" })
    ), { timeout: 2_000 });
    expectRunningBlockKept(calls);
  });
});

function expectRunningBlockKept(calls: Spies) {
  expect(calls.startTimer).not.toHaveBeenCalled();
  expect(calls.stopTimer).not.toHaveBeenCalled();
  expect(calls.createManualEntry).not.toHaveBeenCalled();
}

describe("the description is saved as written (Codex r5)", () => {

  it("after Escape the text is saved verbatim", async () => {
    const { calls, input } = renderBar({ activeEntry: running() });
    const user = await typeInto(input, " @wri");
    await user.keyboard("{Escape}");
    expect(input.value).toBe("Fix bug @wri");
    await waitFor(() => expect(calls.updateActiveDetails).toHaveBeenCalledWith({
      categoryId: "focus",
      description: "Fix bug @wri",
      tagNames: []
    }), { timeout: 2_000 });
  });

  it("a trailing space closes the list and the text is saved as written", async () => {
    const { calls, input } = renderBar({ activeEntry: running() });
    await typeInto(input, " more @wri ");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    await waitFor(() => expect(calls.updateActiveDetails).toHaveBeenLastCalledWith({
      categoryId: "focus",
      description: "Fix bug more @wri ",
      tagNames: []
    }), { timeout: 2_000 });
  });

  it("leaving the field closes the list, keeps the text and saves it", async () => {
    const { calls, input } = renderBar({ activeEntry: running() });
    const user = await typeInto(input, " @wri");
    await user.click(document.body);
    expect(input.value).toBe("Fix bug @wri");
    await waitFor(() => expect(calls.updateActiveDetails).toHaveBeenCalledWith(
      expect.objectContaining({ categoryId: "focus", description: "Fix bug @wri" })
    ), { timeout: 2_000 });
  });

  it("Stop saves the details as shown", async () => {
    const { calls, input } = renderBar({ activeEntry: running() });
    const user = await typeInto(input, " @wri");
    await user.click(screen.getByRole("button", { name: "Stop recording" }));
    expect(calls.stopTimer).toHaveBeenCalledTimes(1);
    // No override: the runtime stops with the draft as it is.
    expect(calls.stopTimer).toHaveBeenCalledWith();
  });

  it("keeps an @word the running block already had", async () => {
    const { calls, input } = renderBar({ activeEntry: running({ description: "Call @mum" }) });
    await typeInto(input, " today");
    await waitFor(() => expect(calls.updateActiveDetails).toHaveBeenCalledWith(
      expect.objectContaining({ description: "Call @mum today" })
    ), { timeout: 2_000 });
  });
});

describe("# Tags stay as they were", () => {
  it("Escape closes the Tags list for that #… only; the next # opens it again", async () => {
    const { input } = renderBar();
    const user = await typeInto(input, "Plan #de");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox", { name: "Tags" })).toBeNull();
    expect(input.value).toBe("Plan #de");
    await user.type(input, " #dee", { skipClick: true });
    expect(screen.getByRole("listbox", { name: "Tags" })).not.toBeNull();
  });

  it("opens the Tags list on #, and Enter adds the tag and removes the #query", async () => {
    const { input } = renderBar();
    const user = await typeInto(input, "Plan #dee");
    const tags = screen.getByRole("listbox", { name: "Tags" });
    const option = within(tags).getByRole("option", { name: "#Deep work" });
    expect(input.getAttribute("aria-controls")).toBe(tags.id);
    expect(input.getAttribute("aria-activedescendant")).toBe(option.id);
    await user.keyboard("{Enter}");
    expect(input.value).toBe("Plan");
    expect(screen.getByRole("button", { name: "#Deep work, remove tag" })).not.toBeNull();
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
  });
});

describe("one floating list style", () => {
  it("draws Suggestions, Tags and Activities as the same surface, heading and rows", async () => {
    const { input } = renderBar();
    const user = userEvent.setup();
    const expectOneStyle = (listbox: HTMLElement, heading: string) => {
      const surface = listbox.closest<HTMLElement>(".df-flist")!;
      expect(surface.className).toContain("ui-floating-surface df-flist");
      const head = surface.querySelector(".df-flist-head > span");
      expect(head?.textContent).toBe(heading);
      expect(head?.getAttribute("aria-hidden")).toBe("true");
      // The Close control is the phone sheet's; on wider screens it is not shown.
      expect((surface.querySelector(".df-flist-close") as HTMLButtonElement).hidden).toBe(true);
      const rows = surface.querySelectorAll('[role="option"]');
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.className).toContain("df-flist-row");
    };

    await user.click(input);
    const suggestions = screen.getByRole("listbox", { name: "Suggestions" });
    expectOneStyle(suggestions, "Suggestions");
    // Rows keep their own content: the suggestion's activity marker and description, with the
    // activity name right-aligned as muted metadata (no play arrow any more: the footer says ↵ start).
    const suggestion = within(suggestions).getAllByRole("option")[0];
    expect(suggestion.querySelector("i")).not.toBeNull();
    expect(suggestion.querySelector(".df-flist-label")).not.toBeNull();
    expect(suggestion.querySelector(".df-flist-meta")?.textContent).toBeTruthy();
    expect(suggestions.querySelector('svg[data-glyph="play"]')).toBeNull();

    await user.type(input, "#", { skipClick: true });
    const tags = screen.getByRole("listbox", { name: "Tags" });
    expectOneStyle(tags, "Tags");
    // An existing tag is named by its visible text and shows its use count as metadata, kept out
    // of that name (WCAG 2.5.3 label in name).
    const tag = within(tags).getByRole("option", { name: "#Deep work" });
    expect(tag.querySelector(".df-flist-label")?.textContent).toBe("#Deep work");
    expect(tag.querySelector(".df-flist-meta")?.getAttribute("aria-hidden")).toBe("true");
    expect(tag.querySelector(".df-flist-meta")?.textContent).toMatch(/^\d+$/);

    await user.keyboard("{Backspace}@");
    expectOneStyle(activities(), "Activities");
    expect(activities().querySelector(".df-flist-block.df-block svg")).not.toBeNull();
    // A pinned activity (a quick start) is marked "Pinned": its accessible description, while its
    // name stays the activity's.
    const writing = within(activities()).getByRole("option", { name: "Writing" });
    expect(writing.querySelector(".df-flist-meta")?.textContent).toBe("Pinned");
    const describedBy = writing.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe("Pinned");
  });

  it("gives each list one footer of keyboard hints, outside the listbox, glyphs hidden and spoken text for screen readers", async () => {
    const { input } = renderBar();
    const user = userEvent.setup();
    const footer = (listbox: HTMLElement) => {
      const foot = listbox.closest<HTMLElement>(".df-flist")!.querySelector<HTMLElement>(".df-flist-foot")!;
      expect(foot).not.toBeNull();
      expect(listbox.contains(foot)).toBe(false);
      for (const kbd of foot.querySelectorAll("kbd")) expect(kbd.getAttribute("aria-hidden")).toBe("true");
      const visual = [...foot.querySelectorAll(".df-flist-hint")]
        .map((hint) => [...hint.querySelectorAll('[aria-hidden="true"]')].map((part) => part.textContent).join(" "))
        .join(" ");
      const spoken = [...foot.querySelectorAll(".sr-only")].map((part) => part.textContent);
      return { spoken, visual };
    };

    await user.click(input);
    expect(footer(screen.getByRole("listbox", { name: "Suggestions" }))).toEqual({
      spoken: ["Type @ to choose an activity.", "Type # to add a tag.", "Enter starts the block."],
      visual: "@ activity · # tag · ↵ start"
    });

    await user.type(input, "@", { skipClick: true });
    expect(footer(activities())).toEqual({
      spoken: ["Up and down arrows choose an activity.", "Enter picks it."],
      visual: "↑↓ choose · ↵ pick"
    });

    await user.keyboard("{Backspace}#");
    expect(footer(screen.getByRole("listbox", { name: "Tags" }))).toEqual({
      spoken: ["Enter adds the tag.", "Backspace removes the typed tag."],
      visual: "↵ add · ⌫ remove"
    });
  });

  it("offers Create “#name” as a real option that creates the typed tag", async () => {
    const { input } = renderBar();
    const user = userEvent.setup();
    await user.type(input, "Plan #launch");
    const tags = screen.getByRole("listbox", { name: "Tags" });
    // Its accessible name is the visible phrase (WCAG 2.5.3 label in name).
    const create = within(tags).getByRole("option", { name: "Create “#launch”" });
    expect(create.hasAttribute("aria-label")).toBe(false);
    expect(create.querySelector(".df-flist-label")?.textContent).toBe("Create “#launch”");
    expect(create.className).toContain("df-flist-row");
    expect(input.getAttribute("aria-activedescendant")).toBe(create.id);
    // The old picker wording is not on this list.
    expect(tags.closest(".df-flist")!.textContent).not.toMatch(/Add ?\/ ?filter tags/);

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "#launch, remove tag" })).not.toBeNull();
    expect(input.value).toBe("Plan");
  });
});

describe("the activity block's empty state", () => {
  it("shows the neutral activity glyph for No activity, never the tag glyph, and the activity's icon once chosen", async () => {
    const { input } = renderBar();
    const empty = screen.getByRole("button", { name: "Activity: No activity" });
    expect(empty.querySelector("svg")?.getAttribute("data-glyph")).toBe("circle-dot");
    expect(empty.querySelector('svg[data-glyph="tag"]')).toBeNull();
    // The only tag glyph in the bar is the description's own tag control.
    expect(screen.getByRole("button", { name: "Add or filter tags" })).not.toBeNull();

    const user = await typeInto(input, "@wri");
    await user.keyboard("{Tab}");
    const chosen = screen.getByRole("button", { name: "Activity: Writing" });
    expect(chosen.querySelector("svg")?.getAttribute("data-glyph")).toBe("pen-line");
  });
});

describe("on phones the lists are sheets", () => {
  function phone() {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 560px)",
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    }));
  }

  it("draws the Activities list as a full-width sheet bounded by the visual viewport, with a 44 px Close", async () => {
    phone();
    const { calls, input } = renderBar();
    const user = await typeInto(input, "Plan @wri");
    const surface = activities().closest<HTMLElement>(".df-flist")!;
    expect(surface.className).toContain("is-sheet");
    expect(surface.style.left).toBe("12px");
    expect(surface.style.right).toBe("12px");
    expect(surface.style.width).toBe("auto");
    expect(surface.style.maxHeight).toMatch(/px$/);
    const close = within(surface).getByRole("button", { name: "Close activities" });
    expect((close as HTMLButtonElement).hidden).toBe(false);

    // Close closes the list like Escape, leaves the typed text, and the field keeps focus.
    await user.click(close);
    expect(input.value).toBe("Plan @wri");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(calls.startTimer).not.toHaveBeenCalled();
  });

  it("Close dismisses only the current token: the next # or @ opens its list again with focus kept", async () => {
    phone();
    const { input } = renderBar();
    const user = await typeInto(input, "Plan #de");
    const tags = () => screen.getByRole("listbox", { name: "Tags" }).closest<HTMLElement>(".df-flist")!;
    await user.click(within(tags()).getByRole("button", { name: "Close tags" }));
    expect(screen.queryByRole("listbox", { name: "Tags" })).toBeNull();
    expect(document.activeElement).toBe(input);
    // Typing on in the dismissed token keeps it closed; the next token reopens it.
    await user.type(input, "e", { skipClick: true });
    expect(screen.queryByRole("listbox", { name: "Tags" })).toBeNull();
    await user.type(input, " #dee", { skipClick: true });
    expect(within(tags()).getByRole("option", { name: "#Deep work" })).not.toBeNull();

    await user.keyboard("{Backspace}{Backspace}{Backspace}{Backspace}@wr");
    const list = activities().closest<HTMLElement>(".df-flist")!;
    await user.click(within(list).getByRole("button", { name: "Close activities" }));
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    // The caret is restored on the next frame, before the next keystroke.
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    await user.type(input, " @wr", { skipClick: true });
    expect(input.value).toBe("Plan #dee @wr @wr");
    expect(optionNames(activities())).toEqual(["Writing"]);
  });

  it("Close with a suggestion focused by ↓ hands focus back to Description (Codex r4)", async () => {
    phone();
    const { input } = renderBar();
    const user = userEvent.setup();
    await user.click(input);
    const suggestions = screen.getByRole("listbox", { name: "Suggestions" }).closest<HTMLElement>(".df-flist")!;
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(within(suggestions).getAllByRole("option")[0]);
    await user.click(within(suggestions).getByRole("button", { name: "Close suggestions" }));
    expect(screen.queryByRole("listbox", { name: "Suggestions" })).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it("Suggestions reopen after Close once you type again", async () => {
    phone();
    const { input } = renderBar();
    const user = userEvent.setup();
    await user.click(input);
    const suggestions = screen.getByRole("listbox", { name: "Suggestions" }).closest<HTMLElement>(".df-flist")!;
    await user.click(within(suggestions).getByRole("button", { name: "Close suggestions" }));
    expect(screen.queryByRole("listbox", { name: "Suggestions" })).toBeNull();
    expect(document.activeElement).toBe(input);
    await user.type(input, "Wr", { skipClick: true });
    expect(screen.getByRole("listbox", { name: "Suggestions" })).not.toBeNull();
  });

  it("gives Suggestions and Tags the same sheet and Close", async () => {
    phone();
    const { input } = renderBar();
    const user = userEvent.setup();
    await user.click(input);
    const suggestions = screen.getByRole("listbox", { name: "Suggestions" }).closest<HTMLElement>(".df-flist")!;
    expect(suggestions.className).toContain("is-sheet");
    await user.click(within(suggestions).getByRole("button", { name: "Close suggestions" }));
    expect(screen.queryByRole("listbox", { name: "Suggestions" })).toBeNull();

    await user.type(input, "#", { skipClick: true });
    const tags = screen.getByRole("listbox", { name: "Tags" }).closest<HTMLElement>(".df-flist")!;
    expect(tags.className).toContain("is-sheet");
    await user.click(within(tags).getByRole("button", { name: "Close tags" }));
    expect(screen.queryByRole("listbox", { name: "Tags" })).toBeNull();
  });
});

describe("the idle example and the old hint line (owner design B1/B2, 13 Oct 2026)", () => {
  it("shows the example in the empty field's placeholder and keeps a plain prompt while recording", () => {
    const { input } = renderBar();
    expect(COMMAND_PLACEHOLDER).toBe("Try “Write report @work #client”");
    expect(input.getAttribute("placeholder")).toBe(COMMAND_PLACEHOLDER);
  });

  it("no longer draws the Try … hint line under the field; the @/# keys live in the Suggestions footer", async () => {
    const { input } = renderBar();
    const user = userEvent.setup();
    await user.click(input);
    const bar = screen.getByTestId("persistent-timer");
    expect(bar.querySelector(".df-cmd-parse")?.textContent).toBe("");
    expect(bar.textContent).not.toContain("@ opens your activities");
    expect(bar.querySelector(".df-cmd-parse .df-cmd-chip")).toBeNull();
    const foot = screen.getByRole("listbox", { name: "Suggestions" }).closest(".df-flist")!.querySelector(".df-flist-foot");
    expect(foot?.textContent).toContain("Type @ to choose an activity.");
  });
});
