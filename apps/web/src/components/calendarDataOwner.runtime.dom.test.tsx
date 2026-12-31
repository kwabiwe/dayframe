// @vitest-environment jsdom

import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { StrictMode, useCallback, useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapData } from "@/lib/queries";
import { beforeSessionChange } from "@/lib/session-change";

// Stability audit 22 Oct 2026 (WEB-UI-3/4/5/6): the web Calendar's data owner across period
// changes and workspace switches. These drive the real AppShellRuntimeProvider. A period change is
// what Calendar navigation does: `loadDate`, then `history.pushState`, which changes the search
// params the provider reads (here: `nav.params` plus a rerender).

const nav = vi.hoisted(() => ({ params: new URLSearchParams("date=2026-08-17") }));
vi.mock("next/navigation", () => ({ useSearchParams: () => nav.params }));

const server = vi.hoisted(() => ({
  workspace: "workspace-A",
  /** Bumped to stand for another device's change to the stored blocks. */
  revision: 1,
  /** Every request, in order (`GET /api/bootstrap?date=…`, `DELETE /api/time-entries/…`). */
  requests: [] as string[],
  /** When set, timer-state requests wait to be released (one at a time). */
  holdTimerState: false,
  held: [] as Array<() => void>,
  /** A bootstrap for this date is read on arrival and answered only when released. */
  holdBootstrapDate: null as string | null,
  releaseBootstrap: null as (() => void) | null,
  holdBootstrapBodyDate: null as string | null,
  /** How the held bootstrap answers once released: normally, with a 500, or by rejecting. */
  heldBootstrapOutcome: "ok" as "ok" | "500" | "reject",
  holdDelete: false,
  finishDelete: null as null | ((ok: boolean) => void)
}));

vi.mock("@/lib/client-auth-fetch", () => ({
  clientFetch: vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    server.requests.push(`${method} ${url}`);
    if (url.startsWith("/api/timer-state")) {
      if (!server.holdTimerState) return { ok: false, status: 503, json: async () => ({}) };
      await new Promise<void>((resolve) => server.held.push(resolve));
      return { ok: true, status: 200, json: async () => ({ activeEntryId: null, updatedAt: null, serverNow: new Date().toISOString() }) };
    }
    if (url.startsWith("/api/bootstrap")) {
      const date = new URL(url, "http://dayframe.test").searchParams.get("date") ?? "2026-08-17";
      const body = bootstrap(date, server.workspace, server.revision);
      if (server.holdBootstrapBodyDate === date) {
        server.holdBootstrapBodyDate = null;
        return { ok: true, status: 200, json: () => new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }) };
      }
      if (server.holdBootstrapDate === date) {
        server.holdBootstrapDate = null;
        await new Promise<void>((resolve) => { server.releaseBootstrap = resolve; });
        if (server.heldBootstrapOutcome === "reject") throw new TypeError("Failed to fetch");
        if (server.heldBootstrapOutcome === "500") return { ok: false, status: 500, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => body };
    }
    if (method === "DELETE") {
      const ok = server.holdDelete ? await new Promise<boolean>((resolve) => { server.finishDelete = resolve; }) : true;
      return { ok, status: ok ? 200 : 409, json: async () => ({ error: "The block could not be deleted." }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  })
}));

const { clientFetch } = await import("@/lib/client-auth-fetch");
const { AppShellRuntimeProvider, useAppShellRuntime, useRuntimePageData } = await import("./AppShellRuntime");
const { TimelineDeleteUndoProvider, useTimelineDeleteUndo } = await import("./useTimelineDeleteUndo");

const ENTRY_IDS: ReadonlySet<string> = new Set(["block-1"]);
// What the harness rendered: the runtime it saw, and every distinct value it showed.
const probe = { runtime: null as ReturnType<typeof useAppShellRuntime> | null, shown: [] as string[] };

beforeEach(() => {
  nav.params = new URLSearchParams("date=2026-08-17");
  server.workspace = "workspace-A";
  server.revision = 1;
  server.requests = [];
  server.holdTimerState = false;
  server.held = [];
  server.holdBootstrapDate = null;
  server.releaseBootstrap = null;
  server.holdBootstrapBodyDate = null;
  server.heldBootstrapOutcome = "ok";
  server.holdDelete = false;
  server.finishDelete = null;
  page = "shell";
  probe.runtime = null;
  probe.shown = [];
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function Harness() {
  const current = useAppShellRuntime();
  const { refresh, shellData } = current;
  // As TimeReviewViews passes it: rebuilt whenever `refresh` is.
  const refreshData = useCallback(async () => {
    await refresh();
  }, [refresh]);
  const { requestDelete } = useTimelineDeleteUndo({ entryIds: ENTRY_IDS, onSynced: refreshData });
  const shown = shellData ? `${shellData.workspace.id}@${shellData.dateRange.selectedDate}#r${shellData.dateRange.weekStart.slice(-2, -1)}` : "";
  useLayoutEffect(() => {
    probe.runtime = current;
    if (probe.shown.at(-1) !== shown) probe.shown.push(shown);
  });
  return <>
    <button onClick={() => requestDelete({ entries: [{ id: "block-1" } as never], label: "Block" })}>Delete</button>
    <output data-testid="shown">{shown}</output>
  </>;
}

function DeleteRoute({ name, onSynced }: { name: string; onSynced: (ids: readonly string[]) => Promise<void> }) {
  const { requestDelete, undoPendingDelete, error, hiddenEntryIds, pendingNotice } = useTimelineDeleteUndo({
    entryIds: ENTRY_IDS, onSynced
  });
  return <section aria-label={name}>
    {!hiddenEntryIds.has("block-1") ? <span>Test block</span> : null}
    <button onClick={() => requestDelete({ entries: [{ id: "block-1" } as never], label: "Test block deleted" })}>Delete</button>
    {pendingNotice && !pendingNotice.isExiting ? <button onClick={undoPendingDelete}>Undo</button> : null}
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}

// The Calendar page as the app renders it: its server props (drawn at page load, for the first
// period) hydrate the runtime from a layout effect, and it shows what useRuntimePageData returns.
const PAGE_PROPS = bootstrap("2026-08-17", "workspace-A", 1);
function PageHarness() {
  const current = useAppShellRuntime();
  const data = useRuntimePageData(PAGE_PROPS);
  const shown = `${data.workspace.id}@${data.dateRange.selectedDate}#r${data.dateRange.weekStart.slice(-2, -1)}`;
  useLayoutEffect(() => {
    probe.runtime = current;
    if (probe.shown.at(-1) !== shown) probe.shown.push(shown);
  });
  return <output data-testid="shown">{shown}</output>;
}

let page: "shell" | "page" = "shell";
const tree = () => <AppShellRuntimeProvider>{page === "page" ? <PageHarness /> : <Harness />}</AppShellRuntimeProvider>;

/** Calendar navigation: load the period, then push its URL. */
async function navigate(view: ReturnType<typeof render>, date: string) {
  await act(async () => { await probe.runtime!.loadDate(date); });
  nav.params = new URLSearchParams(`date=${date}`);
  view.rerender(tree());
  await settle();
}

async function settle(ms = 20) {
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(ms);
    else await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

const shown = () => screen.getByTestId("shown").textContent;
const bootstrapRequests = () => server.requests.filter((request) => request.startsWith("GET /api/bootstrap"));

describe("web Calendar data owner (stability audit WEB-UI-3/4/5/6)", () => {
  it("releases Calendar navigation after a stalled period response and keeps the original view", async () => {
    vi.useFakeTimers();
    const view = render(tree());
    await settle();
    const initial = shown();
    server.holdBootstrapBodyDate = "2026-08-10";
    let outcome: Awaited<ReturnType<NonNullable<typeof probe.runtime>["loadDate"]>> | null = null;
    act(() => {
      void probe.runtime!.loadDate("2026-08-10").then((result) => { outcome = result; });
    });
    expect(probe.runtime!.isDateLoading).toBe(true);
    await settle(15_000);

    expect(outcome).toMatchObject({ ok: false });
    expect(probe.runtime!.isDateLoading).toBe(false);
    expect(probe.runtime!.dateLoadError).toMatch(/couldn’t load that period/i);
    expect(shown()).toBe(initial);
    await navigate(view, "2026-08-10");
    expect(probe.runtime!.dateLoadError).toBeNull();
    expect(shown()).toBe("workspace-A@2026-08-10#r1");
  });

  it("reports the reconciled shell snapshot for the refresh while End it projects a display copy", async () => {
    vi.useFakeTimers();
    page = "page";
    render(tree());
    await settle();
    await act(async () => {
      probe.runtime!.setProjectedEnds?.(new Map([["block-1", "2026-08-17T12:00:00.000Z"]]));
    });
    const onCommit = vi.fn();
    server.revision = 2;
    await act(async () => { await probe.runtime!.refresh({ onCommit }); });
    expect(shown()).toBe("workspace-A@2026-08-17#r2");
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit.mock.calls[0][0]).toBe(probe.runtime!.canonicalShellData);
    expect(onCommit.mock.calls[0][0]).not.toBe(probe.runtime!.data);
  });

  it("a Delete committed after a period change reloads the period shown, not the first one (WEB-UI-3)", async () => {
    vi.useFakeTimers();
    const view = render(tree());
    await settle();
    expect(shown()).toBe("workspace-A@2026-08-17#r1");
    await navigate(view, "2026-08-10");
    expect(shown()).toBe("workspace-A@2026-08-10#r1");

    await act(async () => { screen.getByRole("button", { name: "Delete" }).click(); });
    server.revision = 2;
    const before = server.requests.length;
    await settle(5_500);

    const after = server.requests.slice(before);
    expect(after).toContain("DELETE /api/time-entries/block-1");
    const reloads = after.filter((request) => request.startsWith("GET /api/bootstrap"));
    expect(reloads).toEqual(["GET /api/bootstrap?date=2026-08-10"]);
    expect(shown()).toBe("workspace-A@2026-08-10#r2");
  });

  it("the Delete Undo controller calls the newest onSynced, not the first render's (WEB-UI-3)", async () => {
    vi.useFakeTimers();
    const first = vi.fn(async () => undefined);
    const latest = vi.fn(async () => undefined);
    const { result, rerender } = renderHook(({ onSynced }) => useTimelineDeleteUndo({ entryIds: ENTRY_IDS, onSynced }), {
      initialProps: { onSynced: first }
    });
    rerender({ onSynced: latest });
    act(() => result.current.requestDelete({ entries: [{ id: "block-1" } as never], label: "Block" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_500); });
    expect(latest).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it("keeps Delete Undo after navigation and reports a later server refusal on the destination", async () => {
    vi.useFakeTimers();
    const sync = vi.fn(async () => undefined);
    const route = (name: string) => <StrictMode>
      <TimelineDeleteUndoProvider owner="workspace-A:user" onSynced={sync}>
        <DeleteRoute key={name} name={name} onSynced={sync} />
      </TimelineDeleteUndoProvider>
    </StrictMode>;
    const view = render(route("Today"));
    act(() => screen.getByRole("button", { name: "Delete" }).click());
    view.rerender(route("Calendar"));
    expect(screen.queryByText("Test block")).toBeNull();
    act(() => screen.getByRole("button", { name: "Undo" }).click());
    await settle(5_500);
    expect(server.requests).toEqual([]);
    expect(screen.getByText("Test block")).toBeTruthy();

    server.holdDelete = true;
    act(() => screen.getByRole("button", { name: "Delete" }).click());
    await settle(5_500);
    view.rerender(route("Today"));
    expect(screen.queryByText("Test block")).toBeNull();
    expect(server.requests).toEqual(["DELETE /api/time-entries/block-1"]);
    await act(async () => server.finishDelete?.(false));
    expect(screen.getByText("Test block")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("The block could not be deleted.");
    expect(sync).not.toHaveBeenCalled();
  });

  it("routes a successful delete to the destination refresh and ignores replies after an owner change", async () => {
    vi.useFakeTimers();
    server.holdDelete = true;
    const today = vi.fn(async () => undefined);
    const calendar = vi.fn(async () => undefined);
    const route = (owner: string, name: string, sync: typeof today) => <TimelineDeleteUndoProvider owner={owner} onSynced={today}>
      <DeleteRoute key={name} name={name} onSynced={sync} />
    </TimelineDeleteUndoProvider>;
    const view = render(route("workspace-A:user", "Today", today));
    act(() => screen.getByRole("button", { name: "Delete" }).click());
    await settle(5_500);
    view.rerender(route("workspace-A:user", "Calendar", calendar));
    await act(async () => server.finishDelete?.(true));
    expect(today).not.toHaveBeenCalled();
    expect(calendar).toHaveBeenCalledExactlyOnceWith(["block-1"]);

    act(() => screen.getByRole("button", { name: "Delete" }).click());
    await settle(5_500);
    view.rerender(route("workspace-B:user", "Today", today));
    await act(async () => server.finishDelete?.(false));
    expect(screen.getByText("Test block")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sends a pending delete once before an explicit workspace switch and drops unbound pending work", async () => {
    vi.useFakeTimers();
    const sync = vi.fn(async () => undefined);
    const route = (owner: string) => <TimelineDeleteUndoProvider owner={owner} onSynced={sync}>
      <DeleteRoute name="Today" onSynced={sync} />
    </TimelineDeleteUndoProvider>;
    const view = render(route("workspace-A:user"));
    act(() => screen.getByRole("button", { name: "Delete" }).click());
    await act(async () => beforeSessionChange("workspace"));
    view.rerender(route("workspace-B:user"));
    await settle(5_500);
    expect(server.requests).toEqual(["DELETE /api/time-entries/block-1"]);

    act(() => screen.getByRole("button", { name: "Delete" }).click());
    view.rerender(route("workspace-A:user"));
    await settle(5_500);
    expect(server.requests).toEqual(["DELETE /api/time-entries/block-1"]);
    expect(screen.getByText("Test block")).toBeTruthy();
  });

  it("a period change while a timer-state poll is in flight keeps the 10 s focused poll going (WEB-UI-4)", async () => {
    vi.useFakeTimers();
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    server.holdTimerState = true;
    const view = render(tree());
    await settle(10);
    const polls = () => server.requests.filter((request) => request.includes("/api/timer-state")).length;
    expect(polls()).toBe(1); // held in flight

    await navigate(view, "2026-08-10");
    await act(async () => { server.held.shift()?.(); await vi.advanceTimersByTimeAsync(10); });
    const before = polls();
    for (let second = 0; second < 60; second += 1) {
      await act(async () => { server.held.shift()?.(); await vi.advanceTimersByTimeAsync(1_000); });
    }
    // About one poll every 10 s while focused: never a dead chain.
    expect(polls() - before).toBeGreaterThanOrEqual(5);
    expect(polls() - before).toBeLessThanOrEqual(7);
    focus.mockRestore();
  });

  it("a cached day is shown at once and then fetched again, so another device's change appears (WEB-UI-5)", async () => {
    const view = render(tree());
    await settle();
    await navigate(view, "2026-08-10");
    expect(shown()).toBe("workspace-A@2026-08-10#r1");
    server.revision = 2; // e.g. a Review accepted on the iPhone for the week of the 17th
    const before = bootstrapRequests().length;

    await navigate(view, "2026-08-17");
    await settle();
    expect(bootstrapRequests().slice(before)).toEqual(["GET /api/bootstrap?date=2026-08-17"]);
    expect(shown()).toBe("workspace-A@2026-08-17#r2");
  });

  it("a cached return to the page's own first period is revalidated through its passive hydrate (Codex r1 on #544)", async () => {
    page = "page";
    const view = render(tree());
    await settle();
    expect(shown()).toBe("workspace-A@2026-08-17#r1");
    await navigate(view, "2026-08-10");
    expect(shown()).toBe("workspace-A@2026-08-10#r1");
    server.revision = 2;
    const before = bootstrapRequests().length;

    await navigate(view, "2026-08-17"); // the cache commit, then the page's hydrate of its old props
    await settle();
    expect(bootstrapRequests().slice(before)).toEqual(["GET /api/bootstrap?date=2026-08-17"]);
    expect(shown()).toBe("workspace-A@2026-08-17#r2");
  });

  it("a navigation polls the timer state at once, inside the running chain (Codex r1 on #544)", async () => {
    vi.useFakeTimers();
    const view = render(tree());
    await settle(10);
    const polls = () => server.requests.filter((request) => request.includes("/api/timer-state")).length;
    expect(polls()).toBe(1);
    await settle(1_000); // mid-way to the next scheduled poll (backing off after a failure)
    expect(polls()).toBe(1);
    await navigate(view, "2026-08-10");
    expect(polls()).toBe(2);
  });

  it("a period load still pending from the workspace left never undoes the switch (Codex r1 on #544)", async () => {
    const view = render(tree());
    await settle();
    expect(shown()).toBe("workspace-A@2026-08-17#r1");

    server.holdBootstrapDate = "2026-08-10";
    let outcome: Awaited<ReturnType<NonNullable<typeof probe.runtime>["loadDate"]>> | null = null;
    const pending = probe.runtime!.loadDate("2026-08-10").then((result) => { outcome = result; });
    await settle();
    expect(server.releaseBootstrap).not.toBeNull(); // A's answer for the 10th is held

    server.workspace = "workspace-B";
    await act(async () => { await probe.runtime!.refresh({ force: true }); });
    expect(shown()).toBe("workspace-B@2026-08-17#r1");
    const switchedAt = probe.shown.length - 1;

    await act(async () => { server.releaseBootstrap?.(); await pending; });
    await settle();
    expect(outcome).toMatchObject({ ok: false });
    expect(shown()).toBe("workspace-B@2026-08-17#r1");
    expect(probe.shown.slice(switchedAt).filter((value) => value.startsWith("workspace-A"))).toEqual([]);
    expect(probe.runtime!.dateLoadError).toBeNull(); // dropped quietly, no "Couldn’t load" error
    expect(probe.runtime!.isDateLoading).toBe(false);

    // Nothing is left loading: the next navigation loads B's period.
    await navigate(view, "2026-08-10");
    expect(shown()).toBe("workspace-B@2026-08-10#r1");
  });

  it("the page's old-workspace props never undo a switch on a return to their period (P → Q → switch → P)", async () => {
    page = "page";
    const view = render(tree());
    await settle();
    expect(shown()).toBe("workspace-A@2026-08-17#r1"); // P, from workspace A's page props
    await navigate(view, "2026-08-10"); // Q
    expect(shown()).toBe("workspace-A@2026-08-10#r1");

    // The switch is accepted; router.refresh has not delivered B's page props yet.
    server.workspace = "workspace-B";
    await act(async () => { await probe.runtime!.refresh({ force: true }); });
    expect(shown()).toBe("workspace-B@2026-08-10#r1");
    const switchedAt = probe.shown.length - 1;
    const before = bootstrapRequests().length;

    await navigate(view, "2026-08-17"); // back to P: the page hydrates its old props (workspace A)
    await settle();
    expect(bootstrapRequests().slice(before)).toContain("GET /api/bootstrap?date=2026-08-17");
    expect(shown()).toBe("workspace-B@2026-08-17#r1");
    expect(probe.runtime!.data?.workspace.id).toBe("workspace-B");
    expect(probe.shown.slice(switchedAt).filter((value) => value.startsWith("workspace-A"))).toEqual([]);

    // The cache still serves B: another period and back stays in B.
    await navigate(view, "2026-08-10");
    await navigate(view, "2026-08-17");
    await settle();
    expect(shown()).toBe("workspace-B@2026-08-17#r1");
    expect(probe.shown.slice(switchedAt).filter((value) => value.startsWith("workspace-A"))).toEqual([]);
  });

  it.each(["500", "reject"] as const)("a period load from the workspace left that fails (%s) after the switch shows no error", async (outcome) => {
    render(tree());
    await settle();
    server.holdBootstrapDate = "2026-08-10";
    server.heldBootstrapOutcome = outcome;
    let result: Awaited<ReturnType<NonNullable<typeof probe.runtime>["loadDate"]>> | null = null;
    const pending = probe.runtime!.loadDate("2026-08-10").then((value) => { result = value; });
    await settle();
    expect(server.releaseBootstrap).not.toBeNull();

    server.workspace = "workspace-B";
    await act(async () => { await probe.runtime!.refresh({ force: true }); });
    expect(shown()).toBe("workspace-B@2026-08-17#r1");

    await act(async () => { server.releaseBootstrap?.(); await pending; });
    await settle();
    expect(result).toMatchObject({ ok: false });
    expect(probe.runtime!.dateLoadError).toBeNull();
    expect(probe.runtime!.isDateLoading).toBe(false);
    expect(shown()).toBe("workspace-B@2026-08-17#r1");
  });

  it("adds an activity, splits and keeps Add time open only for the workspace they were opened in", async () => {
    render(tree());
    await settle();
    const inA = probe.runtime!;
    const ownerA = `${inA.data!.user.id}:${inA.data!.workspace.id}`;
    act(() => inA.openManualEntry());
    expect(probe.runtime!.isManualEntryOpen).toBe(true);

    server.workspace = "workspace-B";
    await act(async () => { await probe.runtime!.refresh({ force: true }); });
    expect(probe.runtime!.data?.workspace.id).toBe("workspace-B");
    expect(probe.runtime!.isManualEntryOpen).toBe(false);
    const before = vi.mocked(clientFetch).mock.calls.length;
    expect(await inA.createCategory("From A")).toMatchObject({ ok: false });
    expect(await probe.runtime!.splitActiveTimer(Date.now(), { entryId: "block-1", owner: ownerA })).toMatchObject({ ok: false });
    expect(vi.mocked(clientFetch).mock.calls.length).toBe(before);

    await act(async () => { await probe.runtime!.createCategory("From B"); });
    const sent = vi.mocked(clientFetch).mock.calls.find(([url]) => url === "/api/categories");
    expect(sent?.[1]?.headers).toMatchObject({ "x-dayframe-web-owner": `${probe.runtime!.data!.user.id}:workspace-B` });
  });

  it("after a workspace switch, the old workspace's cached days are never shown (WEB-UI-6)", async () => {
    const view = render(tree());
    await settle();
    await navigate(view, "2026-08-10");
    await navigate(view, "2026-08-17");
    expect(shown()).toBe("workspace-A@2026-08-17#r1");

    // The profile popover / Settings switch: POST /api/workspace/switch, then a forced refresh.
    server.workspace = "workspace-B";
    await act(async () => { await probe.runtime!.refresh({ force: true }); });
    expect(shown()).toBe("workspace-B@2026-08-17#r1");
    const switchedAt = probe.shown.length - 1;

    await navigate(view, "2026-08-10");
    await settle();
    expect(shown()).toBe("workspace-B@2026-08-10#r1");
    expect(probe.shown.slice(switchedAt).filter((value) => value.startsWith("workspace-A"))).toEqual([]);
  });
});

function bootstrap(date: string, workspace: string, revision: number): BootstrapData {
  return {
    viewerTimeZone: null,
    activeEntry: null,
    categories: [],
    tags: [],
    entries: [],
    historyEntries: [],
    dayEntries: [],
    weekEntries: [],
    // The revision rides in a range field the cache keeps per day (shared fields come from the
    // current snapshot on a cache hit).
    dateRange: { selectedDate: date, dayStart: `${date}T00:00:00.000Z`, dayEnd: `${date}T23:59:59.000Z`, weekStart: `${date}T00:00:00.00${revision}Z`, weekEnd: `${date}T23:59:59.000Z` },
    user: { id: "user-1", dailyGoalMinutes: 480, weeklyGoalMinutes: 2400, goalsRevision: 1 },
    workspace: { id: workspace, name: workspace },
    workspaces: [{ id: workspace, name: workspace }]
  } as unknown as BootstrapData;
}
