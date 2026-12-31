// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BootstrapData, TimeEntryRow } from "@/lib/queries";

let runtime: Record<string, unknown>;

vi.mock("@/components/AppShellRuntime", () => ({
  useAppShellRuntime: () => runtime
}));

const { PersistentTimerBar } = await import("./PersistentTimerBar");

// jsdom has no modal dialogs: enough of one for the running block's split dialog.
HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); };
HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) { this.removeAttribute("open"); };

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("Blocks command block", () => {
  it("logs a finished block ending now for a trailing duration, with the chosen activity", async () => {
    runtime = runtimeFixture({ categoryId: "focus", description: "Plan launch 45m", tagNames: ["Deep work"] });
    render(<PersistentTimerBar />);

    const add = screen.getByRole("button", { name: "Add 45m ending now" });
    expect(screen.getByText("logs a finished block ending now")).not.toBeNull();
    await act(async () => { fireEvent.click(add); });

    const createManualEntry = runtime.createManualEntry as ReturnType<typeof vi.fn>;
    expect(createManualEntry).toHaveBeenCalledTimes(1);
    const input = createManualEntry.mock.calls[0][0];
    expect(input).toMatchObject({ categoryId: "focus", description: "Plan launch", tagNames: ["Deep work"] });
    expect(Date.parse(input.stoppedAt) - Date.parse(input.startedAt)).toBe(45 * 60 * 1000);
    expect(runtime.startTimer).not.toHaveBeenCalled();
    const clear = (runtime.setTimerDraft as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as (draft: unknown) => unknown;
    const submitted = { categoryId: "focus", description: "Plan launch 45m", tagNames: ["Deep work"] };
    expect(clear(submitted)).toEqual({ categoryId: "", description: "", tagNames: [] });
    // Text typed while the add was in flight is kept.
    const newer = { categoryId: "", description: "Next block", tagNames: [] };
    expect(clear(newer)).toBe(newer);
    expect(screen.getByText("Added 45m to Focus.")).not.toBeNull();
  });

  it("sends an unconfirmed duration command again under the same id and times, and a confirmed one afresh", async () => {
    runtime = runtimeFixture({ categoryId: "focus", description: "Plan launch 45m" });
    const create = runtime.createManualEntry as ReturnType<typeof vi.fn>;
    create.mockResolvedValueOnce({ ok: false, unconfirmed: true, error: "Not confirmed" });
    render(<PersistentTimerBar />);
    const press = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add 45m ending now" })); });
    await press();
    await press();
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    await press();
    expect(create.mock.calls[2][1]).not.toBe(create.mock.calls[0][1]);
  });

  it("keeps a later unconfirmed command's id and times when an earlier one is confirmed after it", async () => {
    runtime = runtimeFixture({ description: "First 45m" });
    const create = runtime.createManualEntry as ReturnType<typeof vi.fn>;
    let confirmFirst!: (outcome: unknown) => void;
    create.mockReturnValueOnce(new Promise((resolve) => { confirmFirst = resolve; }));
    create.mockResolvedValueOnce({ ok: false, unconfirmed: true, error: "Not confirmed" });
    const { rerender } = render(<PersistentTimerBar />);
    const press = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Add .* ending now$/ })); });
    await press();
    runtime = { ...runtime, ...runtimeFixture({ description: "Second 30m" }), createManualEntry: create };
    rerender(<PersistentTimerBar />);
    await press();
    await act(async () => { confirmFirst({ ok: true }); });
    await press();
    expect(create.mock.calls[2]).toEqual(create.mock.calls[1]);
  });

  // Codex r5 on #361: only a choice from the `@` Activities list sets the activity and removes
  // its `@query`; an `@word` left in the text is description text, saved as written.
  it("a typed @word left in the text does not change the activity square", () => {
    runtime = runtimeFixture({ description: "Plan @writ" });
    render(<PersistentTimerBar />);
    expect(screen.getByRole("button", { name: "Activity: No activity" })).not.toBeNull();
  });

  it("starts the block with a typed @word kept as description text", async () => {
    runtime = runtimeFixture({ description: "Plan launch @focus" });
    render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Start a block" })); });
    expect(runtime.startTimer).toHaveBeenCalledWith({ categoryId: "", description: "Plan launch @focus", tagNames: [] });
    expect(runtime.createManualEntry).not.toHaveBeenCalled();
  });

  it("keeps a failed add's text and shows why", async () => {
    runtime = runtimeFixture({ description: "Plan 1h" });
    (runtime.createManualEntry as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, error: "That time overlaps." });
    render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add 1h ending now" })); });
    expect(runtime.setTimerDraft).not.toHaveBeenCalled();
    expect(screen.getByText("That time overlaps.")).not.toBeNull();
  });

  it("starts pinned quick starts with keys 1–6, but not while typing or with a popup open", () => {
    runtime = runtimeFixture();
    render(<PersistentTimerBar />);
    const startTimer = runtime.startTimer as ReturnType<typeof vi.fn>;

    fireEvent.keyDown(screen.getByLabelText("Description"), { key: "1" });
    expect(startTimer).not.toHaveBeenCalled();

    const popup = document.createElement("button");
    popup.setAttribute("aria-haspopup", "menu");
    popup.setAttribute("aria-expanded", "true");
    document.body.append(popup);
    fireEvent.keyDown(document.body, { key: "1" });
    expect(startTimer).not.toHaveBeenCalled();
    popup.remove();

    fireEvent.keyDown(document.body, { key: "1", metaKey: true });
    fireEvent.keyDown(document.body, { key: "1", repeat: true });
    expect(startTimer).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "2" });
    expect(startTimer).toHaveBeenCalledWith({ categoryId: "write", description: "", tagNames: [] }, { dedupeRunning: true });
  });

  it("draws quick starts as activity blocks with their key and marks the one recording", () => {
    runtime = runtimeFixture({ activeEntry: timeEntry({ categoryId: "write", categoryName: "Writing" }) });
    render(<PersistentTimerBar />);
    const recording = screen.getByRole("button", { name: "Recording Writing (2)" });
    expect(recording.className).toContain("df-block");
    expect(recording.className).toContain("is-recording");
    expect(recording.getAttribute("style")).toContain("--block: light-dark(");
    expect(screen.getByRole("button", { name: "Start Focus (1)" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Stop recording" })).not.toBeNull();
  });
});

describe("Command block menus and switch toasts (UIA-202/209/210)", () => {
  it("says Switched with the time logged to the block it replaced, without Undo", async () => {
    const running = timeEntry({ categoryId: "focus", categoryName: "Focus", description: "Plan launch" });
    runtime = runtimeFixture({ activeEntry: running });
    // The toast names what the Start actually replaced when it ran (here an earlier queued block),
    // timed to the switch, not the block on screen when the quick start was pressed.
    (runtime.startTimer as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      own: true,
      alreadyRunning: false,
      unchanged: null,
      replaced: { ...running, id: "queued", description: "Standup", startedAt: "2026-08-14T09:30:00.000Z" },
      switchedAt: "2026-08-14T09:42:00.000Z"
    });
    render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Start Writing (2)" })); });
    expect(runtime.startTimer).toHaveBeenCalledWith({ categoryId: "write", description: "", tagNames: [] }, { dedupeRunning: true });
    // Two lines, as on iPhone (owner decision 15 Oct 2026): the message over a muted detail.
    expect(screen.getByRole("status").querySelector(".df-toast-message")?.textContent).toBe("Switched to Writing");
    expect(screen.getByRole("status").querySelector(".df-toast-detail")?.textContent).toBe("12m logged to Standup");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("says Already recording when the Start found exactly that block running", async () => {
    const running = timeEntry({ categoryId: "focus", categoryName: "Focus" });
    runtime = runtimeFixture({ activeEntry: running });
    (runtime.startTimer as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true, own: true, alreadyRunning: true, unchanged: running, replaced: null, switchedAt: "2026-08-14T09:42:00.000Z"
    });
    render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Recording Focus (1)" })); });
    // The decision is the mutation owner's (it runs after anything queued), not the bar's.
    expect(runtime.startTimer).toHaveBeenCalledWith({ categoryId: "focus", description: "", tagNames: [] }, { dedupeRunning: true });
    expect(screen.getByRole("status").textContent).toContain("Already recording Focus");
  });

  it("announces nothing for a Start a later Start superseded", async () => {
    runtime = runtimeFixture({ activeEntry: timeEntry({ categoryId: "focus", categoryName: "Focus" }) });
    (runtime.startTimer as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true, own: false, alreadyRunning: false, unchanged: null,
      replaced: timeEntry({ categoryId: "focus", categoryName: "Focus" }), switchedAt: "2026-08-14T09:42:00.000Z"
    });
    render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Start Writing (2)" })); });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows no toast for a start with nothing running, or a rejected switch", async () => {
    runtime = runtimeFixture();
    render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Start Focus (1)" })); });
    expect(screen.queryByRole("status")).toBeNull();
    cleanup();
    runtime = runtimeFixture({ activeEntry: timeEntry({ categoryId: "focus", categoryName: "Focus" }) });
    (runtime.startTimer as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, error: "Offline" });
    render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Start Writing (2)" })); });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("names the running block's menu action Discard", () => {
    runtime = runtimeFixture({ activeEntry: timeEntry({ categoryId: "focus", categoryName: "Focus" }) });
    render(<PersistentTimerBar />);
    expect(screen.getByRole("menuitem", { hidden: true, name: /Discard/ }).textContent).toContain("Discard");
  });

  it("discards the running block at once and offers Undo, which starts it again at its own start (WUI-008)", async () => {
    const running = timeEntry({ categoryId: "focus", categoryName: "Focus", description: "Plan launch" });
    runtime = runtimeFixture({ activeEntry: running, description: "Plan launch", tagNames: ["Deep work"] });
    const { rerender } = render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { hidden: true, name: /Discard/ })); });
    expect(runtime.deleteActiveTimer).toHaveBeenCalledTimes(1);
    // The runtime now has nothing running.
    runtime = { ...runtime, shellData: { ...(runtime.shellData as BootstrapData), activeEntry: null, entries: [] } };
    rerender(<PersistentTimerBar />);
    expect(screen.getByRole("status").textContent).toContain("Discarded Plan launch");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Undo" })); });
    expect(runtime.startTimer).toHaveBeenCalledWith(
      { categoryId: "focus", description: "Plan launch", tagNames: ["Deep work"] },
      expect.objectContaining({ startedAt: running.startedAt })
    );
    // The restore is checked inside the timer's queue: refused once something covers that time.
    const { guard } = (runtime.startTimer as ReturnType<typeof vi.fn>).mock.calls[0][1] as { guard: (snapshot: BootstrapData) => string | null };
    const covering = timeEntry({ id: "b", startedAt: "2026-08-14T09:30:00.000Z", stoppedAt: "2026-08-14T09:40:00.000Z" });
    expect(guard({ ...(runtime.shellData as BootstrapData), activeEntry: null, entries: [covering] })).toContain("covers that time");
    expect(guard({ ...(runtime.shellData as BootstrapData), activeEntry: null, entries: [] })).toBeNull();
    // Never into another account or workspace.
    expect(guard({ ...(runtime.shellData as BootstrapData), activeEntry: null, entries: [], workspace: { id: "other" } } as unknown as BootstrapData)).toContain("changed");
  });

  it("says why a refused restore cannot happen, and offers Try again with the same start after a failure (Codex r1 on #469)", async () => {
    const running = timeEntry({ categoryId: "focus", categoryName: "Focus", description: "Plan launch" });
    runtime = runtimeFixture({ activeEntry: running, description: "Plan launch" });
    const { rerender } = render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { hidden: true, name: /Discard/ })); });
    runtime = { ...runtime, shellData: { ...(runtime.shellData as BootstrapData), activeEntry: null, entries: [] } };
    rerender(<PersistentTimerBar />);

    (runtime.startTimer as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, error: "Unable to start the block: 503" });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Undo" })); });
    expect(screen.getByRole("status").textContent).toContain("Couldn't bring back Plan launch.");
    (runtime.startTimer as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, error: "Another block now covers that time, so the discarded one can't come back." });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); });
    const calls = (runtime.startTimer as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][1]).toEqual(expect.objectContaining({ startedAt: running.startedAt }));
    // Refused: the reason, and no button to press again.
    expect(screen.getByRole("status").textContent).toContain("covers that time");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("hides Undo once another block is running, and adds no toast when the discard fails", async () => {
    const running = timeEntry({ categoryId: "focus", categoryName: "Focus", description: "Plan launch" });
    runtime = runtimeFixture({ activeEntry: running, description: "Plan launch" });
    const { rerender } = render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { hidden: true, name: /Discard/ })); });
    // Something else started meanwhile: no Undo, so it is never replaced by the discarded block.
    runtime = { ...runtime, shellData: { ...(runtime.shellData as BootstrapData), activeEntry: timeEntry({ id: "other", description: "Other" }) } };
    rerender(<PersistentTimerBar />);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();

    cleanup();
    runtime = runtimeFixture({ activeEntry: running, description: "Plan launch" });
    (runtime.deleteActiveTimer as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, error: "Offline" });
    render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { hidden: true, name: /Discard/ })); });
    expect(screen.queryByText(/Discarded/)).toBeNull();
  });
});

describe("Switch from the running block menu", () => {
  it("searches an unpinned activity and starts a fresh block through Quick Start", async () => {
    runtime = runtimeFixture({ activeEntry: timeEntry({ categoryId: "focus" }), description: "Plan launch" });
    render(<PersistentTimerBar />);
    fireEvent.click(screen.getByRole("button", { name: "More block actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Switch" }));

    expect(screen.getByRole("dialog", { name: "Switch" })).not.toBeNull();
    expect(screen.queryByRole("option", { name: "Focus" })).toBeNull();
    const search = screen.getByRole("combobox", { name: "Search or enter a description" });
    fireEvent.change(search, { target: { value: "learn" } });
    expect(screen.getByRole("option", { name: "Learning" })).not.toBeNull();
    expect(runtime.startTimer).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(search, { key: "Enter" }); });

    expect(runtime.startTimer).toHaveBeenCalledExactlyOnceWith(
      { categoryId: "learn", description: "", tagNames: [] },
      { dedupeRunning: true, expectedRunningEntryId: "running-entry", guard: expect.any(Function) }
    );
    expect(screen.queryByRole("dialog", { name: "Switch" })).toBeNull();
  });

  it("offers the same suggestions as Start and keeps the chosen activity and tags", async () => {
    runtime = runtimeFixture({ activeEntry: timeEntry({ categoryId: "focus" }), taskSuggestions: [{
      key: "plan", categoryId: "focus", categoryName: "Focus", categoryColor: "mint", description: "Plan next sprint",
      lastSeenAt: "2026-08-14T08:00:00Z", score: 4, section: "recent", useCount: 3, totalSeconds: 3600,
      tagNames: ["Deep work"]
    }] });
    render(<PersistentTimerBar />);
    fireEvent.click(screen.getByRole("button", { name: "More block actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Switch" }));
    const suggestion = screen.getByRole("option", { name: /Plan next sprint.*Deep work.*Focus/ });
    expect(suggestion.tabIndex).toBe(-1);
    expect(screen.getByRole("listbox").tabIndex).toBe(-1);
    expect(fireEvent.mouseDown(suggestion)).toBe(false);
    const search = screen.getByRole("combobox", { name: "Search or enter a description" });
    fireEvent.change(search, { target: { value: "sprint" } });
    await act(async () => { fireEvent.keyDown(search, { key: "Enter" }); });
    expect(runtime.startTimer).toHaveBeenCalledExactlyOnceWith(
      { categoryId: "focus", description: "Plan next sprint", tagNames: ["Deep work"] },
      { dedupeRunning: true, expectedRunningEntryId: "running-entry", guard: expect.any(Function) }
    );
  });

  it("switches once to the typed description when no suggestion matches", async () => {
    runtime = runtimeFixture({ activeEntry: timeEntry({ categoryId: "focus" }) });
    render(<PersistentTimerBar />);
    fireEvent.click(screen.getByRole("button", { name: "More block actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Switch" }));
    const search = screen.getByRole("combobox", { name: "Search or enter a description" });
    const start = screen.getByRole<HTMLButtonElement>("button", { name: "Switch to new block" });
    expect(start.disabled).toBe(true);
    fireEvent.change(search, { target: { value: "  New customer handover  " } });
    expect(screen.getByRole("status").textContent).toBe("No matching suggestions or activities.");
    expect(runtime.startTimer).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(start); fireEvent.click(start); });
    expect(runtime.startTimer).toHaveBeenCalledExactlyOnceWith(
      { categoryId: "", description: "New customer handover", tagNames: [] },
      { dedupeRunning: true, expectedRunningEntryId: "running-entry", guard: expect.any(Function) }
    );
    expect(runtime.createManualEntry).not.toHaveBeenCalled();
  });

  it("moves focus to Add time when the running block stops while the picker is open", () => {
    runtime = runtimeFixture({ activeEntry: timeEntry({ categoryId: "focus" }) });
    const { rerender } = render(<PersistentTimerBar />);
    fireEvent.click(screen.getByRole("button", { name: "More block actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Switch" }));
    screen.getByRole("combobox", { name: "Search or enter a description" }).focus();

    runtime = runtimeFixture();
    rerender(<PersistentTimerBar />);

    expect(screen.queryByRole("dialog", { name: "Switch" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add time manually" }));
  });

  it("closes for a new running block before its draft scope updates", () => {
    runtime = { ...runtimeFixture({ activeEntry: timeEntry({ categoryId: "focus" }) }), timerDraftScope: "old-scope" };
    const { rerender } = render(<PersistentTimerBar />);
    fireEvent.click(screen.getByRole("button", { name: "More block actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Switch" }));
    expect(screen.getByRole("dialog", { name: "Switch" })).not.toBeNull();

    runtime.shellData = {
      ...(runtime.shellData as BootstrapData),
      activeEntry: timeEntry({ id: "replacement" })
    };
    rerender(<PersistentTimerBar />);

    expect(screen.queryByRole("dialog", { name: "Switch" })).toBeNull();
    expect(runtime.startTimer).not.toHaveBeenCalled();
  });

  it.each(["activity", "new block"])("does not switch a replacement block before choosing %s", (kind) => {
    runtime = runtimeFixture({ activeEntry: timeEntry({ categoryId: "focus" }) });
    render(<PersistentTimerBar />);
    fireEvent.click(screen.getByRole("button", { name: "More block actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Switch" }));

    (runtime.readShellData as ReturnType<typeof vi.fn>).mockReturnValue({
      ...(runtime.shellData as BootstrapData),
      activeEntry: timeEntry({ id: "replacement" })
    });
    if (kind === "activity") {
      fireEvent.click(screen.getByRole("option", { name: "Learning" }));
    } else {
      fireEvent.change(screen.getByRole("combobox", { name: "Search or enter a description" }), { target: { value: "New block" } });
      fireEvent.click(screen.getByRole("button", { name: "Switch to new block" }));
    }

    expect(runtime.startTimer).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Switch" })).toBeNull();
    expect(screen.getByText("The running block changed. Open Switch again.")).not.toBeNull();
  });
});

describe("Split for the running block (owner 28 Oct 2026)", () => {
  it("sits beside Discard and splits at the chosen minute, then offers Undo while the second part runs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-14T10:00:30.000Z"));
    const running = timeEntry({ categoryId: "focus", categoryName: "Focus", description: "Plan launch" });
    runtime = runtimeFixture({ activeEntry: running, description: "Plan launch" });
    render(<PersistentTimerBar />);
    const items = screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent?.trim());
    expect(items).toEqual(["Switch", "Split", "Discard"]);
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { hidden: true, name: "Split" })); });
    const dialog = screen.getByRole("dialog", { hidden: true, name: "Split running block" });
    // From its start to now: the line starts in the middle, on a minute, and moves in whole minutes.
    const line = screen.getByRole("slider", { hidden: true, name: "Split at" }) as HTMLInputElement;
    expect(new Date(Number(line.value)).toISOString()).toBe("2026-08-14T09:30:00.000Z");
    expect(Number(line.min)).toBe(Date.parse("2026-08-14T09:01:00.000Z"));
    expect(Number(line.max)).toBe(Date.parse("2026-08-14T09:59:00.000Z"));
    fireEvent.change(line, { target: { value: String(Date.parse("2026-08-14T09:45:20.000Z")) } });
    const confirm = Array.from(dialog.querySelectorAll("button")).find((button) => button.textContent?.startsWith("Split at"))!;
    await act(async () => { fireEvent.click(confirm); });
    expect(runtime.splitActiveTimer).toHaveBeenCalledWith(Date.parse("2026-08-14T09:45:00.000Z"), { entryId: "running-entry", owner: expect.any(String) });
    expect(screen.queryByRole("dialog", { hidden: true, name: "Split running block" })).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Split Plan launch at");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Undo" })); });
    expect(runtime.joinSplitTimer).toHaveBeenCalledWith({ entryId: "running-entry", newEntryId: "second-part", commandId: expect.stringMatching(/^web-join-/) });
  });

  it("keeps the dialog open with the reason when the split is refused, and offers Try again when Undo fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-14T10:00:30.000Z"));
    runtime = runtimeFixture({ activeEntry: timeEntry({ description: "Plan launch" }), description: "Plan launch" });
    (runtime.splitActiveTimer as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, error: "This block changed somewhere else." });
    render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { hidden: true, name: "Split" })); });
    const dialog = screen.getByRole("dialog", { hidden: true, name: "Split running block" });
    const confirm = () => Array.from(dialog.querySelectorAll("button")).find((button) => button.textContent?.startsWith("Split at"))!;
    await act(async () => { fireEvent.click(confirm()); });
    expect(screen.getByRole("alert", { hidden: true }).textContent).toContain("changed somewhere else");
    await act(async () => { fireEvent.click(confirm()); });
    (runtime.joinSplitTimer as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, error: "Offline" });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Undo" })); });
    expect(screen.getByRole("status").textContent).toContain("Couldn't put Plan launch back together.");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); });
    // Try again is the same Undo: the same command id, so one the server already did is answered as done (Codex r1 on #607).
    const joins = (runtime.joinSplitTimer as ReturnType<typeof vi.fn>).mock.calls.map(([split]) => split.commandId);
    expect(joins).toHaveLength(2);
    expect(joins[0]).toMatch(/^web-join-/);
    expect(joins[1]).toBe(joins[0]);
  });

  it("never closes while the split is on its way, Escape included (Codex r1 on #607)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-14T10:00:30.000Z"));
    runtime = runtimeFixture({ activeEntry: timeEntry({ description: "Plan launch" }), description: "Plan launch" });
    let finish: ((value: unknown) => void) | undefined;
    (runtime.splitActiveTimer as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { hidden: true, name: "Split" })); });
    const dialog = screen.getByRole("dialog", { hidden: true, name: "Split running block" });
    const confirm = Array.from(dialog.querySelectorAll("button")).find((button) => button.textContent?.startsWith("Split at"))!;
    await act(async () => { fireEvent.click(confirm); });
    fireEvent.keyDown(screen.getByRole("slider", { hidden: true, name: "Split at" }), { key: "Escape" });
    expect(screen.queryByRole("dialog", { hidden: true, name: "Split running block" })).not.toBeNull();
    const keep = Array.from(dialog.querySelectorAll("button")).find((button) => button.textContent === "Keep as one")!;
    fireEvent.click(keep);
    expect(screen.queryByRole("dialog", { hidden: true, name: "Split running block" })).not.toBeNull();
    await act(async () => { finish?.({ ok: false, error: "Offline" }); });
  });

  it("says why when the split leaves nothing running: the dialog goes and a notice stays (Codex r5 on #607)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-14T10:00:30.000Z"));
    runtime = runtimeFixture({ activeEntry: timeEntry({ description: "Plan launch" }), description: "Plan launch" });
    (runtime.splitActiveTimer as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      (runtime.readShellData as ReturnType<typeof vi.fn>).mockReturnValue({ ...(runtime.shellData as BootstrapData), activeEntry: null });
      return { ok: false, error: "This block was already split and put back together." };
    });
    render(<PersistentTimerBar />);
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { hidden: true, name: "Split" })); });
    const dialog = screen.getByRole("dialog", { hidden: true, name: "Split running block" });
    const confirm = Array.from(dialog.querySelectorAll("button")).find((button) => button.textContent?.startsWith("Split at"))!;
    await act(async () => { fireEvent.click(confirm); });
    expect(screen.queryByRole("dialog", { hidden: true, name: "Split running block" })).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("already split and put back together");
  });

  it("closes Split when another block or workspace takes over, and never splits what runs then", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-14T10:00:30.000Z"));
    const open = async () => {
      runtime = runtimeFixture({ activeEntry: timeEntry({ description: "Plan launch" }), description: "Plan launch" });
      const view = render(<PersistentTimerBar />);
      await act(async () => { fireEvent.click(screen.getByRole("menuitem", { hidden: true, name: "Split" })); });
      expect(screen.queryByRole("dialog", { hidden: true, name: "Split running block" })).not.toBeNull();
      return view;
    };
    const first = await open();
    runtime = runtimeFixture({ activeEntry: timeEntry({ id: "another-block" }) });
    first.rerender(<PersistentTimerBar />);
    expect(screen.queryByRole("dialog", { hidden: true, name: "Split running block" })).toBeNull();
    first.unmount();

    const second = await open();
    const moved = { ...(runtime.shellData as BootstrapData), workspace: { id: "other", name: "Other" } } as BootstrapData;
    runtime = { ...runtime, shellData: moved, readShellData: vi.fn(() => moved) };
    second.rerender(<PersistentTimerBar />);
    expect(screen.queryByRole("dialog", { hidden: true, name: "Split running block" })).toBeNull();
  });

  it("can't split a block under two minutes yet", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-14T09:01:30.000Z"));
    runtime = runtimeFixture({ activeEntry: timeEntry() });
    render(<PersistentTimerBar />);
    const split = screen.getByRole("menuitem", { hidden: true, name: "Split" });
    expect(split.getAttribute("aria-disabled")).toBe("true");
    await act(async () => { fireEvent.click(split); });
    expect(screen.queryByRole("dialog", { hidden: true, name: "Split running block" })).toBeNull();
  });
});

function runtimeFixture(overrides: {
  activeEntry?: TimeEntryRow | null;
  categoryId?: string;
  description?: string;
  tagNames?: string[];
  taskSuggestions?: BootstrapData["taskSuggestions"];
} = {}) {
  const activeEntry = overrides.activeEntry ?? null;
  const data = {
    activeEntry,
    categories: [
      { id: "focus", name: "Focus", color: "mint", isPinned: true },
      { id: "write", name: "Writing", color: "blue", isPinned: true },
      { id: "learn", name: "Learning", color: "violet", isPinned: false }
    ],
    categoryUsage: [],
    dateRange: { selectedDate: "2026-08-14" },
    entries: activeEntry ? [activeEntry] : [],
    tags: [{ id: "deep-work", name: "Deep work", normalizedName: "deep work", usageCount: 2 }],
    taskSuggestions: overrides.taskSuggestions ?? [],
    user: { id: "user" },
    workspace: { id: "workspace", name: "Personal" }
  } as unknown as BootstrapData;
  return {
    clearTimerError: vi.fn(),
    closeManualEntry: vi.fn(),
    createCategory: vi.fn().mockResolvedValue({ ok: true }),
    createManualEntry: vi.fn().mockResolvedValue({ ok: true }),
    deleteActiveTimer: vi.fn().mockResolvedValue({ ok: true }),
    joinSplitTimer: vi.fn().mockResolvedValue({ ok: true }),
    isSameBlock: (left: string, right: string) => left === right,
    splitActiveTimer: vi.fn().mockResolvedValue({ ok: true, entryId: "running-entry", newEntryId: "second-part", running: true }),
    isManualEntryOpen: false,
    isTimerBusy: false,
    openManualEntry: vi.fn(),
    readShellData: vi.fn(() => data),
    setTimerDraft: vi.fn(),
    shellData: data,
    startTimer: vi.fn().mockResolvedValue({ ok: true }),
    stopTimer: vi.fn().mockResolvedValue({ ok: true }),
    timerDraft: {
      categoryId: overrides.categoryId ?? activeEntry?.categoryId ?? "",
      description: overrides.description ?? "",
      tagNames: overrides.tagNames ?? []
    },
    timerError: null,
    updateActiveDetails: vi.fn().mockResolvedValue({ ok: true }),
    updateActiveStartTime: vi.fn().mockResolvedValue({ ok: true })
  };
}

function timeEntry(overrides: Partial<TimeEntryRow> = {}): TimeEntryRow {
  return {
    id: "running-entry",
    projectId: null,
    projectName: null,
    projectColor: null,
    clientName: null,
    categoryId: null,
    categoryName: null,
    categoryColor: null,
    placeId: null,
    placeName: null,
    source: "manual_app",
    confidence: "high",
    reviewStatus: "confirmed",
    description: null,
    startedAt: "2026-08-14T09:00:00.000Z",
    stoppedAt: null,
    updatedAt: "2026-08-14T09:00:00.000Z",
    durationSeconds: 3_600,
    tagNames: [],
    tags: [],
    ...overrides
  };
}

describe("Space shortcut contract", () => {
  it("ignores a held Space so one press makes one block change", async () => {
    const { readFileSync } = await import("node:fs");
    const shell = readFileSync(`${process.cwd()}/src/components/AppShell.tsx`, "utf8");
    expect(shell).toMatch(/if \(bare && event\.code === "Space"\) \{[\s\S]*?if \(event\.repeat\) return;[\s\S]*?void toggleTimer\(\);/);
  });
});
