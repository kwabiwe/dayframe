// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { basePaletteCommands } from "@/lib/command-palette";

const mocks = vi.hoisted(() => ({ clientFetch: vi.fn() }));
vi.mock("@/lib/client-auth-fetch", () => ({ clientFetch: mocks.clientFetch }));

const { CommandPalette } = await import("./CommandPalette");

const commands = basePaletteCommands({
  activities: [{ id: "focus", name: "Focus", color: "mint", isPinned: true }],
  theme: "dark"
});

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value() { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value() { this.open = false; } });
  mocks.clientFetch.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderPalette() {
  const onRun = vi.fn();
  const onStartTyped = vi.fn();
  render(<CommandPalette commands={commands} onClose={vi.fn()} onRun={onRun} onStartTyped={onStartTyped} />);
  const input = screen.getByRole("combobox", { name: "Search and commands" });
  return { input, onRun, onStartTyped };
}

describe("CommandPalette", () => {
  it("moves the active option with the arrow keys and runs it with Enter", () => {
    const { input, onRun } = renderPalette();
    const options = screen.getAllByRole("option");
    expect(input.getAttribute("aria-activedescendant")).toBe(options[0].id);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(options[1].id);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.getAttribute("aria-activedescendant")).toBe(options.at(-1)!.id);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ id: "shortcuts" }));
  });

  it("filters as you type and runs a clicked option", () => {
    const { input, onRun } = renderPalette();
    fireEvent.change(input, { target: { value: "cal" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["CalendarG C"]);
    fireEvent.click(screen.getByRole("option", { name: /Calendar/ }));
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ action: { kind: "navigate", href: "/timeline" } }));
  });

  it("adds past work from search and starts the typed text when nothing matches", async () => {
    vi.useFakeTimers();
    mocks.clientFetch.mockResolvedValue(new Response(JSON.stringify({ results: [] }), { status: 200 }));
    const { input, onStartTyped } = renderPalette();
    fireEvent.change(input, { target: { value: "Quarterly memo" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(mocks.clientFetch).toHaveBeenCalledWith("/api/search?q=Quarterly%20memo", expect.anything());
    expect(screen.getByText(/Press Enter to start a block called/)).not.toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onStartTyped).toHaveBeenCalledWith("Quarterly memo");
  });

  it("does not start typed text while history is still being searched", async () => {
    vi.useFakeTimers();
    let answer: ((value: Response) => void) | undefined;
    mocks.clientFetch.mockReturnValue(new Promise<Response>((resolve) => { answer = resolve; }));
    const { input, onStartTyped, onRun } = renderPalette();
    fireEvent.change(input, { target: { value: "Quarterly memo" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onStartTyped).not.toHaveBeenCalled();
    expect(onRun).not.toHaveBeenCalled();
    expect(screen.queryByText(/Nothing matches/)).toBeNull();
    await act(async () => { answer?.(new Response(JSON.stringify({ results: [] }), { status: 200 })); });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onStartTyped).toHaveBeenCalledWith("Quarterly memo");
  });

  it("names each section for assistive technology", () => {
    renderPalette();
    expect(screen.getByRole("group", { name: "Start" })).not.toBeNull();
    expect(screen.getByRole("group", { name: "Go to" })).not.toBeNull();
  });

  it("shows search results as Start again", async () => {
    vi.useFakeTimers();
    mocks.clientFetch.mockResolvedValue(new Response(JSON.stringify({ results: [{
      id: "activity:1", kind: "activity", label: "Quarterly memo", detail: "Focus", occurredAt: null, entryId: null,
      categoryId: "focus", categoryName: "Focus", categoryColor: "mint", placeId: null, description: "Quarterly memo",
      tagNames: [], startedAt: null, stoppedAt: null, durationSeconds: null
    }] }), { status: 200 }));
    const { input, onRun } = renderPalette();
    fireEvent.change(input, { target: { value: "memo" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByText("Start again")).not.toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ group: "Start again" }));
  });

  it("puts the saved place above keyboard-selectable visits without duplicating Place", async () => {
    vi.useFakeTimers();
    const place = { id: "place:p", kind: "place", label: "QA Gym", detail: "Place", placeId: "p" };
    mocks.clientFetch.mockResolvedValue(new Response(JSON.stringify({ results: [
      place,
      { id: "entry:1", kind: "entry", label: "Workout", visitPlace: "QA Gym", entryId: "1",
        categoryName: "Fitness", tagNames: ["cardio"], occurredAt: "2026-12-17T10:00:00",
        stoppedAt: "2026-12-17T11:00:00", durationSeconds: 3600 },
      { ...place, id: "place:q", placeId: "q", label: "QA Park" }
    ] })));
    const { input, onRun } = renderPalette();
    fireEvent.change(input, { target: { value: "qa" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const rows = screen.getAllByRole("option");
    expect(rows[0].textContent).toBe("QA Gym");
    expect(rows[1].textContent).toContain("Workout");
    expect(rows[1].textContent).toContain("#cardio");
    expect(screen.queryByText("Place · Place")).toBeNull();
    expect(screen.getByRole("group", { name: "Previous visits" })).toBeTruthy();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({
      action: { kind: "navigate", href: "/timeline?date=2026-12-17&scope=day&view=list&entry=1" }
    }));
  });

  it("keeps tagged and untagged history compact and keyboard-selectable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 15));
    const entry = {
      id: "entry:1", kind: "entry", label: "Vibe coding", detail: "Work", entryId: "1",
      categoryId: "focus", categoryName: "Coding", categoryColor: "mint", placeId: null, description: "Vibe coding",
      tagNames: ["dayframe", "ios"], startedAt: "2026-12-18T09:05:00", occurredAt: "2026-12-18T09:05:00",
      stoppedAt: "2026-12-18T09:50:00", durationSeconds: 2700
    };
    mocks.clientFetch.mockResolvedValue(new Response(JSON.stringify({ results: [
      entry,
      { ...entry, id: "entry:2", entryId: "2", occurredAt: "2026-12-17T09:05:00", tagNames: [] },
      { ...entry, id: "entry:3", entryId: "3", occurredAt: "2025-12-17T09:05:00", tagNames: [] }
    ] })));
    const { input, onRun } = renderPalette();
    fireEvent.change(input, { target: { value: "vibe coding" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const rows = screen.getAllByRole("option");
    expect(rows[0].textContent).toContain("Coding#dayframe#ios");
    expect(rows[0].textContent).toContain("Today, 18 Dec");
    expect(rows[0].textContent).toContain("45m");
    expect(rows[1].textContent).toContain("Yesterday, 17 Dec");
    expect(rows[1].textContent).not.toContain("#");
    expect(rows[2].textContent).toContain("17 Dec 2025");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(rows[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ id: "found:entry:2" }));
  });
});
