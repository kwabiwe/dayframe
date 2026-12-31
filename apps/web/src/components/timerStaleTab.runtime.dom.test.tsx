// @vitest-environment jsdom

import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapData, TimeEntryRow } from "@/lib/queries";
import { WEB_TIMER_DISCARD_OWNER_HEADER } from "@/lib/time-entry-details-precondition";

// Production report, 13 Oct 2026 (web timer bar): a running "BAU" / Work / #Cubic block was edited
// to "app testing" / Coding / no tags in one window; within a second or two the description went
// back to "BAU". The other window (also polling) refreshed, kept its own copy of the description
// as a pending edit and autosaved it back. These tests drive real AppShellRuntimeProvider
// instances (two of them stand for two tabs) against one fake server that, like the real one,
// changes only the fields a PATCH sends and refuses (409) a save whose `expectedDetails` no longer
// match.

type Details = { categoryId: string | null; description: string | null; tagNames: string[] };
type Hold = "patch" | "start" | "bootstrap" | "discard" | "stop";

const server = {
  entry: null as TimeEntryRow | null,
  /** Every PATCH body exactly as sent. */
  patches: [] as Array<{ url: string; body: Record<string, unknown> }>,
  deletes: [] as string[],
  dropDiscardReply: false,
  stallDiscardReply: false,
  refuseDiscard: false,
  /** Every Stop, by the block it names. */
  stops: [] as string[],
  refuseStop: false,
  refusePatch: false,
  posts: [] as Record<string, unknown>[],
  conflicts: 0,
  /** 409s caused by a stale `expectedUpdatedAt` alone. */
  versionConflicts: 0,
  holdNext: null as Hold | null,
  release: null as (() => void) | null,
  /** A bootstrap held mid-flight answers with the server copy it read when it arrived. */
  heldBootstrapSnapshot: null as TimeEntryRow | null
};

async function maybeHold(kind: Hold) {
  if (server.holdNext !== kind) return;
  server.holdNext = null;
  await new Promise<void>((resolve) => { server.release = resolve; });
}

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("date=2026-08-17")
}));

vi.mock("@/lib/client-auth-fetch", () => ({
  clientFetch: vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
    if (url === "/api/timer-state") {
      return reply(200, { activeEntryId: server.entry?.id ?? null, updatedAt: server.entry?.updatedAt ?? null });
    }
    if (url.startsWith("/api/bootstrap")) {
      // Read now (as the server would), answered later if held: a stale answer.
      const read = server.entry ? { ...server.entry } : null;
      await maybeHold("bootstrap");
      const date = new URL(url, "http://dayframe.test").searchParams.get("date") ?? "2026-08-17";
      return reply(200, bootstrap(read, date));
    }
    if (method === "PATCH" && url.startsWith("/api/time-entries/")) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      server.patches.push({ url, body });
      if (url !== `/api/time-entries/${server.entry?.id}`) return reply(404, { error: "Block not found." });
      await maybeHold("patch");
      if (server.refusePatch) return reply(500, { error: "Start time refused." });
      const { expectedDetails, expectedUpdatedAt, ...sent } = body as Partial<Details> & {
        expectedDetails?: Partial<Details>;
        expectedUpdatedAt?: string;
      };
      if (expectedDetails && detailsChanged(server.entry!, expectedDetails)) {
        server.conflicts += 1;
        return reply(409, { error: "Changed elsewhere", code: "time_entry_details_conflict", entry: server.entry });
      }
      // As the server: a version written since is refused too (Codex r3 on #539), whatever changed
      // (the same 409; counted apart when the details alone would have passed).
      if (expectedUpdatedAt && Date.parse(expectedUpdatedAt) !== Date.parse(server.entry!.updatedAt)) {
        server.versionConflicts += 1;
        return reply(409, { error: "Changed elsewhere", code: "time_entry_details_conflict", entry: server.entry });
      }
      const updatedAt = new Date(Date.parse(server.entry!.updatedAt) + 60_000).toISOString();
      server.entry = { ...server.entry!, ...sent, ...("categoryId" in sent ? categoryFields(sent.categoryId ?? null) : {}), updatedAt } as TimeEntryRow;
      if ("tagNames" in sent) server.entry = { ...server.entry, tags: tagsFor(sent.tagNames ?? []) };
      return reply(200, { ok: true, id: server.entry.id, updatedAt });
    }
    if (method === "DELETE" && url.startsWith("/api/time-entries/")) {
      server.deletes.push(url);
      await maybeHold("discard");
      if (server.refuseDiscard) return reply(409, { error: "Discard refused." });
      if (url !== `/api/time-entries/${server.entry?.id}`) {
        return new Headers(init?.headers).get(WEB_TIMER_DISCARD_OWNER_HEADER) === "user:workspace"
          ? reply(200, { ok: true }) : reply(404, { error: "Block not found." });
      }
      server.entry = null;
      if (server.dropDiscardReply) throw new TypeError("Lost the Discard reply after commit");
      if (server.stallDiscardReply) await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
      return reply(200, { ok: true });
    }
    if (method === "POST" && url === "/api/time-entries") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      server.posts.push(body);
      await maybeHold("start");
      server.entry = entry({
        id: `started-${server.posts.length}`,
        ...categoryFields((body.categoryId as string | undefined) ?? null),
        description: (body.description as string | undefined) ?? null,
        tagNames: (body.tagNames as string[] | undefined) ?? [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
      return reply(200, { timeEntryId: server.entry.id });
    }
    if (method === "POST" && url === "/api/events") {
      const body = JSON.parse(String(init?.body)) as { type: string; rawPayload: { targetEntryId: string } };
      if (body.type !== "timer_stop") return reply(500, {});
      server.stops.push(body.rawPayload.targetEntryId);
      await maybeHold("stop");
      if (server.refuseStop) return reply(409, { error: "Stop refused." });
      if (server.entry?.id === body.rawPayload.targetEntryId) server.entry = null;
      return reply(200, { ok: true });
    }
    return reply(500, {});
  })
}));

vi.setConfig({ testTimeout: 20_000 });

const { clientFetch } = await import("@/lib/client-auth-fetch");
const { AppShellRuntimeProvider, useAppShellRuntime } = await import("./AppShellRuntime");
const { PersistentTimerBar } = await import("./PersistentTimerBar");

// Polls and periodic refreshes run only while the page is visible: the tests keep both tabs
// "hidden" so every refresh happens exactly where a test asks for it (as a poll would).
beforeEach(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  server.entry = null;
  server.patches = [];
  server.deletes = [];
  server.dropDiscardReply = false;
  server.stallDiscardReply = false;
  server.refuseDiscard = false;
  server.stops = [];
  server.refuseStop = false;
  server.refusePatch = false;
  server.posts = [];
  server.conflicts = 0;
  server.versionConflicts = 0;
  server.holdNext = null;
  server.release = null;
});

afterEach(() => {
  delete (document as { visibilityState?: unknown }).visibilityState;
  cleanup();
  document.body.innerHTML = "";
});

const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

type Runtime = ReturnType<typeof useAppShellRuntime>;

/** One tab: its own provider and timer bar, loaded with the server's copy. */
async function openTab() {
  const handle = { runtime: null as Runtime | null };
  function Tab() {
    const runtime = useAppShellRuntime();
    handle.runtime = runtime;
    const { hydrate } = runtime;
    useEffect(() => hydrate(bootstrap(server.entry)), [hydrate]);
    return runtime.shellData ? <PersistentTimerBar /> : null;
  }
  const { container, unmount } = render(<AppShellRuntimeProvider><Tab /></AppShellRuntimeProvider>);
  await waitFor(() => expect(container.querySelector('input[name="timer-description"]')).not.toBeNull());
  const input = container.querySelector('input[name="timer-description"]') as HTMLInputElement;
  const runtime = () => handle.runtime!;
  return {
    container,
    input,
    runtime,
    unmount,
    refresh: () => act(async () => { await runtime().refresh({ force: true }); }),
    activity: () => container.querySelector('button[aria-label^="Activity:"]')?.getAttribute("aria-label") ?? null,
    async type(keys: string) {
      const user = userEvent.setup();
      await user.click(input);
      await user.keyboard(keys);
    },
    async clearAndType(text: string) {
      const user = userEvent.setup();
      await user.click(input);
      await user.clear(input);
      await user.keyboard(text);
    }
  };
}

/** Each PATCH body without its version (asserted on its own where it matters). */
const bodies = () => server.patches.map((patch) => {
  const body = { ...(patch.body as Record<string, unknown>) };
  delete body.expectedUpdatedAt;
  return body;
});

describe("a second tab never writes a stale timer description back", () => {
  it("the owner's report: tab Y refreshes onto tab X's edit, adopts it and never PATCHes", async () => {
    server.entry = entry({ description: "BAU", ...categoryFields("work"), tagNames: ["Cubic"], tags: tagsFor(["Cubic"]) });
    const x = await openTab();
    const y = await openTab();
    // Y once had a trailing space typed after "BAU" (saved as "BAU", so never autosaved): before the
    // fix this left Y's description "dirty" for the rest of the block.
    await y.type("{End} ");
    await wait(900);
    expect(server.patches).toEqual([]);

    // X: clear "BAU", type "app testing", choose Coding, remove #Cubic.
    await x.clearAndType("app testing @cod");
    await userEvent.setup().keyboard("{Enter}");
    expect(x.activity()).toBe("Activity: Coding");
    const removeCubic = x.container.querySelector('button[aria-label="#Cubic, remove tag"]') as HTMLButtonElement | null;
    expect(removeCubic).not.toBeNull();
    await userEvent.setup().click(removeCubic!);
    await waitFor(() => expect(server.entry).toMatchObject({ description: "app testing", categoryId: "coding", tagNames: [] }), { timeout: 3_000 });
    await wait(900);
    // Everything X sent was its own edit, each based on what it had loaded.
    for (const body of bodies()) expect(body).toHaveProperty("expectedDetails");
    expect(bodies().some((body) => body.description === "BAU")).toBe(false);
    const xPatches = server.patches.length;

    // Y's poll notices and refreshes: Y shows X's edit and sends nothing.
    await y.refresh();
    await waitFor(() => expect(y.input.value).toBe("app testing"));
    expect(y.activity()).toBe("Activity: Coding");
    expect(y.container.querySelector('button[aria-label="#Cubic, remove tag"]')).toBeNull();
    await wait(1_500);
    expect(server.patches).toHaveLength(xPatches);

    // X's next refresh keeps the owner's edit.
    await x.refresh();
    await wait(900);
    expect(x.input.value).toBe("app testing");
    expect(server.entry).toMatchObject({ description: "app testing", categoryId: "coding", tagNames: [] });
  });

  it("an untouched tab adopts every newer field and never autosaves them back", async () => {
    server.entry = entry({ description: "BAU", ...categoryFields("work"), tagNames: ["Cubic"], tags: tagsFor(["Cubic"]) });
    const x = await openTab();
    const y = await openTab();
    await x.clearAndType("app testing");
    await waitFor(() => expect(server.entry?.description).toBe("app testing"), { timeout: 3_000 });
    await wait(900);
    expect(bodies()).toEqual([
      { description: "app testing", expectedDetails: { description: "BAU" } }
    ]);
    await y.refresh();
    expect(y.input.value).toBe("app testing");
    expect(y.activity()).toBe("Activity: Work");
    await wait(1_200);
    expect(server.patches).toHaveLength(1);
  });

  it("an edit based on a description changed elsewhere is refused (409); the tab adopts the server copy", async () => {
    server.entry = entry({ description: "BAU", ...categoryFields("work") });
    const x = await openTab();
    const y = await openTab();
    await x.clearAndType("app testing");
    await waitFor(() => expect(server.entry?.description).toBe("app testing"), { timeout: 3_000 });
    await wait(900);
    expect(server.patches).toHaveLength(1);
    // Y has not refreshed yet and edits its stale copy.
    await y.type("{End} more");
    await waitFor(() => expect(server.conflicts).toBe(1), { timeout: 3_000 });
    expect(bodies()[1]).toEqual({ description: "BAU more", expectedDetails: { description: "BAU" } });
    await waitFor(() => expect(y.input.value).toBe("app testing"));
    await wait(1_200);
    expect(server.patches).toHaveLength(2);
    expect(server.entry?.description).toBe("app testing");
  });

  it("edits to different fields in two tabs both survive (only edited fields are sent)", async () => {
    server.entry = entry({ description: "BAU", ...categoryFields("work") });
    const x = await openTab();
    const y = await openTab();
    await x.type("{End} @cod{Enter}");
    await waitFor(() => expect(server.entry?.categoryId).toBe("coding"), { timeout: 3_000 });
    await wait(900);
    expect(bodies()).toEqual([
      { categoryId: "coding", expectedDetails: { categoryId: "work" } }
    ]);
    // Y, still showing Work, edits only the description.
    expect(y.activity()).toBe("Activity: Work");
    await y.type("{End} notes");
    await waitFor(() => expect(server.entry?.description).toBe("BAU notes"), { timeout: 3_000 });
    expect(bodies()[1]).toEqual({ description: "BAU notes", expectedDetails: { description: "BAU" } });
    // Y's copy was a version behind: refused once for its version alone, then sent again at the
    // current one (its description still held its base), so neither edit is lost (Codex r3 on #539).
    expect(server.versionConflicts).toBe(1);
    expect(bodies()[2]).toEqual(bodies()[1]);
    expect(Date.parse(String(server.patches[2]?.body.expectedUpdatedAt)))
      .toBeGreaterThan(Date.parse(String(server.patches[1]?.body.expectedUpdatedAt)));
    expect(server.entry).toMatchObject({ categoryId: "coding", description: "BAU notes" });
    await y.refresh();
    expect(y.activity()).toBe("Activity: Coding");
    expect(y.input.value).toBe("BAU notes");
  });
});

describe("one tab: a stale copy answered after its own save never writes back", () => {
  it("a period load requested before the PATCH and answered while it is pending", async () => {
    server.entry = entry({ description: "BAU" });
    const tab = await openTab();
    server.holdNext = "patch";
    await tab.clearAndType("app testing");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    const releasePatch = server.release!;
    server.release = null;
    // The previous day loads while the save is pending: its copy of the block still says "BAU".
    await act(async () => { await tab.runtime().loadDate("2026-08-16"); });
    expect(tab.input.value).toBe("app testing");
    // The acknowledgement lands; its follow-up refresh is slow.
    server.holdNext = "bootstrap";
    await act(async () => { releasePatch(); });
    await waitFor(() => expect(server.release).not.toBeNull());
    await wait(50);
    expect(tab.input.value).toBe("app testing");
    await act(async () => { server.release?.(); });
    await wait(1_500);
    expect(tab.input.value).toBe("app testing");
    expect(server.patches.map((patch) => patch.body.description)).toEqual(["app testing"]);
    expect(server.entry?.description).toBe("app testing");
  });

  it("a refresh requested before the PATCH and answered after it is dropped", async () => {
    server.entry = entry({ description: "BAU" });
    const tab = await openTab();
    server.holdNext = "bootstrap";
    let stale: Promise<unknown> = Promise.resolve();
    act(() => { stale = tab.runtime().refresh({ force: true }); });
    await waitFor(() => expect(server.release).not.toBeNull());
    const releaseStale = server.release!;
    server.release = null;
    await tab.clearAndType("app testing");
    await waitFor(() => expect(server.entry?.description).toBe("app testing"), { timeout: 3_000 });
    await act(async () => { releaseStale(); await stale; });
    await wait(1_200);
    expect(tab.input.value).toBe("app testing");
    expect(server.patches.map((patch) => patch.body.description)).toEqual(["app testing"]);
  });
});

describe("full review, 30 Dec 2026", () => {
  const planFor = (description: string) => ({
    durationSeconds: 60,
    payload: { description },
    resolved: { categoryId: "work", description, tagNames: [], startedAt: server.entry!.startedAt, stoppedAt: null }
  } as unknown as Parameters<Runtime["updateActiveEntryFromCalendar"]>[0]["plan"]);

  it("an editor opened on one block never saves onto the block that replaced it", async () => {
    server.entry = entry({ description: "BAU" });
    const tab = await openTab();
    server.entry = entry({ id: "replacement", description: "Other work" });
    await tab.refresh();
    let outcome: unknown;
    await act(async () => { outcome = await tab.runtime().updateActiveEntryFromCalendar({ entryId: "041b6dd9", plan: planFor("wrong block") }); });
    expect(outcome).toMatchObject({ ok: false });
    expect(server.patches).toEqual([]);
    expect(tab.input.value).toBe("Other work");
  });

  it("an editor save whose reply never comes is given up, so Stop is not held back", async () => {
    server.entry = entry({ description: "BAU" });
    const tab = await openTab();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(clientFetch).mockImplementationOnce(stalled).mockImplementationOnce(stalled);
      let outcome: unknown;
      act(() => { void tab.runtime().updateActiveEntryFromCalendar({ entryId: "041b6dd9", plan: planFor("stalled") }).then((value) => { outcome = value; }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(20_500); });
      expect(outcome).toMatchObject({ ok: false });
      expect(tab.runtime().isTimerBusy).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

const stalled: typeof fetch = (_url, init) => new Promise((_resolve, reject) => {
  init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
});

describe("Codex r1 on #387", () => {
  it("an editor save (quick/inline editor) owns the base: typing while it is pending is saved, never a false 409", async () => {
    server.entry = entry({ description: "BAU" });
    const tab = await openTab();
    server.holdNext = "patch";
    const plan = {
      durationSeconds: 2_100,
      payload: { description: "from quick editor" },
      resolved: {
        categoryId: "work",
        description: "from quick editor",
        tagNames: [] as string[],
        startedAt: server.entry.startedAt,
        stoppedAt: null
      }
    } as unknown as Parameters<Runtime["updateActiveEntryFromCalendar"]>[0]["plan"];
    let saved: Promise<unknown> = Promise.resolve();
    act(() => { saved = tab.runtime().updateActiveEntryFromCalendar({ entryId: server.entry!.id, plan }); });
    await waitFor(() => expect(server.patches).toHaveLength(1));
    await waitFor(() => expect(tab.input.value).toBe("from quick editor"));
    // Newer typing in the bar while the editor's PATCH is pending.
    await tab.clearAndType("newer toolbar edit");
    await act(async () => { server.release?.(); await saved; });
    await waitFor(() => expect(server.entry?.description).toBe("newer toolbar edit"), { timeout: 3_000 });
    expect(server.conflicts).toBe(0);
    expect(bodies()[1]).toEqual({ description: "newer toolbar edit", expectedDetails: { description: "from quick editor" } });
    await wait(900);
    expect(tab.input.value).toBe("newer toolbar edit");
  });

  it("a switch whose outgoing edit is refused (409) keeps the notice on screen", async () => {
    server.entry = entry({ description: "BAU" });
    const tab = await openTab();
    // Another window changes the description; this tab has not refreshed.
    server.entry = { ...server.entry, description: "app testing", updatedAt: "2026-10-13T07:31:02.905Z" };
    await tab.type("{End} more");
    const quickStart = Array.from(tab.container.querySelectorAll("button"))
      .find((button) => /^Start Coding/.test(button.getAttribute("aria-label") ?? button.textContent ?? ""));
    expect(quickStart).toBeDefined();
    await userEvent.setup().click(quickStart!);
    await waitFor(() => expect(server.posts).toHaveLength(1), { timeout: 3_000 });
    expect(server.conflicts).toBe(1);
    await waitFor(() => expect(tab.activity()).toBe("Activity: Coding"));
    await wait(300);
    const alert = tab.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("your edit to it was not saved");
  });
});

describe("a block that started elsewhere meanwhile is another block", () => {
  it("gets its own Stop while the last one still reloads", async () => {
    server.entry = entry({ id: "original" });
    const tab = await openTab();
    server.holdNext = "bootstrap";
    let first!: Promise<unknown>;
    act(() => { first = tab.runtime().stopTimer(); });
    await waitFor(() => expect(server.stops).toHaveLength(1));
    await waitFor(() => expect(server.release).not.toBeNull());
    const releaseReload = server.release!;
    server.entry = entry({ id: "newer", description: "Recording elsewhere" });
    await tab.refresh();
    expect(tab.runtime().shellData?.activeEntry?.id).toBe("newer");
    let second!: Promise<unknown>;
    act(() => { second = tab.runtime().stopTimer(); });
    expect(second).not.toBe(first);
    await act(async () => { releaseReload(); await first; await second; });
    expect(server.stops).toEqual(["original", "newer"]);
    expect(server.entry).toBeNull();
  });

  it("stays, with its draft, when the original's Stop or start time is refused", async () => {
    for (const action of ["stop", "start time"] as const) {
      server.entry = entry({ id: "original", description: "Before" });
      server.refuseStop = server.refusePatch = true;
      const tab = await openTab();
      server.holdNext = action === "stop" ? "stop" : "patch";
      server.release = null;
      let acting!: Promise<unknown>;
      act(() => {
        acting = action === "stop" ? tab.runtime().stopTimer() : tab.runtime().updateActiveStartTime("2026-08-17T08:30:00.000Z");
      });
      await waitFor(() => expect(server.release).not.toBeNull());
      const release = server.release! as () => void;
      server.entry = entry({ id: "newer", description: "Recording elsewhere" });
      await tab.refresh();
      expect(tab.runtime().shellData?.activeEntry?.id, action).toBe("newer");
      await act(async () => { release(); await acting; });
      expect(tab.runtime().shellData?.activeEntry?.id, action).toBe("newer");
      expect(tab.input.value, action).toBe("Recording elsewhere");
      tab.unmount();
    }
  });
});

describe("a server answer that lands while a timer change waits is kept", () => {
  it("a Stop queued behind a Start still stops the block when a load shows the real one first", async () => {
    const tab = await openTab();
    server.holdNext = "start";
    await tab.type("Plan{Enter}");
    await waitFor(() => expect(server.release).not.toBeNull());
    const releaseStart = server.release! as () => void;
    let stopping!: Promise<unknown>;
    act(() => { stopping = tab.runtime().stopTimer(); });
    server.entry = entry({ id: "started-1", description: "Plan" });
    await tab.refresh();
    expect(tab.runtime().shellData?.activeEntry?.id).toBe("started-1");
    let outcome: unknown;
    await act(async () => { releaseStart(); outcome = await stopping; });
    expect(outcome).toEqual({ ok: true });
    expect(server.stops).toEqual(["started-1"]);
  });

  it("a refused Stop doesn't bring back a block the server has since said is stopped", async () => {
    server.entry = entry({ id: "original" });
    server.refuseStop = true;
    const tab = await openTab();
    server.holdNext = "stop";
    let stopping!: Promise<unknown>;
    act(() => { stopping = tab.runtime().stopTimer(); });
    await waitFor(() => expect(server.release).not.toBeNull());
    server.entry = null;
    await tab.refresh();
    await act(async () => { server.release!(); await stopping; });
    expect(tab.runtime().shellData?.activeEntry ?? null).toBeNull();
  });

  it("a refused Stop brings the block back after a load that still said it was running", async () => {
    server.entry = entry({ id: "original", description: "Before" });
    server.refuseStop = true;
    const tab = await openTab();
    server.holdNext = "stop";
    let stopping!: Promise<unknown>;
    act(() => { stopping = tab.runtime().stopTimer(); });
    await waitFor(() => expect(server.release).not.toBeNull());
    await tab.refresh();
    expect(tab.runtime().shellData?.activeEntry ?? null).toBeNull();
    await act(async () => { server.release!(); await stopping; });
    expect(tab.runtime().shellData?.activeEntry?.id).toBe("original");
    expect(tab.input.value).toBe("Before");
  });

  it("a refused Stop brings the block back when nothing newer says otherwise", async () => {
    server.entry = entry({ id: "original", description: "Before" });
    server.refuseStop = true;
    const tab = await openTab();
    await act(async () => { await tab.runtime().stopTimer(); });
    expect(tab.runtime().shellData?.activeEntry?.id).toBe("original");
    expect(tab.input.value).toBe("Before");
  });

  it("a refused start time never writes old details over a newer copy of the block", async () => {
    server.entry = entry({ id: "original", description: "Before" });
    server.refusePatch = true;
    const tab = await openTab();
    server.holdNext = "patch";
    let editing!: Promise<unknown>;
    act(() => { editing = tab.runtime().updateActiveStartTime("2026-08-17T08:30:00.000Z"); });
    await waitFor(() => expect(server.release).not.toBeNull());
    server.entry = entry({ id: "original", description: "Changed elsewhere", updatedAt: new Date(Date.now() + 60_000).toISOString() });
    await tab.refresh();
    await act(async () => { server.release!(); await editing; });
    await wait(900);
    expect(tab.input.value).toBe("Changed elsewhere");
    // The start time (tried twice), and never the old description.
    expect(bodies().every((body) => !("description" in body))).toBe(true);
  });
});

describe("Discard deletes the real block, never the optimistic id", () => {
  async function startPlan(hold: "start" | "bootstrap") {
    const tab = await openTab();
    server.holdNext = hold;
    await tab.type("Plan{Enter}");
    await waitFor(() => expect(server.posts).toHaveLength(1));
    await waitFor(() => expect(server.release).not.toBeNull());
    const release = server.release!;
    server.release = null;
    return { ...tab, release: () => act(async () => { release(); }) };
  }

  it("POST resolved, its bootstrap held: the DELETE goes to the id the POST returned", async () => {
    const tab = await startPlan("bootstrap");
    expect(tab.runtime().shellData?.activeEntry?.id).toMatch(/^optimistic-timer:/);
    let outcome: unknown;
    await act(async () => { outcome = await tab.runtime().deleteActiveTimer(); });
    expect(outcome).toEqual({ ok: true });
    expect(server.deletes).toEqual(["/api/time-entries/started-1"]);
    expect(server.entry).toBeNull();
    await tab.release();
  });

  it("POST in flight: Discard waits behind the Start, then deletes the real block", async () => {
    const tab = await startPlan("start");
    let discarded: Promise<unknown> = Promise.resolve();
    act(() => { discarded = tab.runtime().deleteActiveTimer(); });
    await wait(50);
    expect(server.deletes).toEqual([]);
    await tab.release();
    let outcome: unknown;
    await act(async () => { outcome = await discarded; });
    expect(outcome).toEqual({ ok: true });
    expect(server.deletes).toEqual(["/api/time-entries/started-1"]);
    expect(server.entry).toBeNull();
    await wait(300);
    expect(tab.runtime().shellData?.activeEntry ?? null).toBeNull();
  });

  it("confirms the same Discard when the first reply is lost after commit", async () => {
    server.entry = entry({ id: "original", description: "Discard this" });
    const tab = await openTab();
    server.dropDiscardReply = true;
    await act(async () => {
      expect(await tab.runtime().deleteActiveTimer()).toEqual({ ok: true });
    });
    expect(server.deletes).toEqual(["/api/time-entries/original", "/api/time-entries/original"]);
    expect(tab.runtime().shellData?.activeEntry).toBeNull();
    expect(tab.runtime().timerError).toBeNull();
  });

  it("releases a stalled Discard after ten seconds and retries the exact block", async () => {
    server.entry = entry({ id: "original" });
    const tab = await openTab();
    server.stallDiscardReply = true;
    vi.useFakeTimers();
    try {
      let discarded!: ReturnType<Runtime["deleteActiveTimer"]>;
      act(() => { discarded = tab.runtime().deleteActiveTimer(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(9_999); });
      expect(server.deletes).toEqual(["/api/time-entries/original"]);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(await discarded).toEqual({ ok: true });
      expect(server.deletes).toEqual(["/api/time-entries/original", "/api/time-entries/original"]);
      expect(tab.runtime().isTimerBusy).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a replacement block and its draft when the original Discard is refused", async () => {
    server.entry = entry({ id: "original", description: "Discard this" });
    const tab = await openTab();
    server.holdNext = "discard";
    server.refuseDiscard = true;
    let discarded!: ReturnType<Runtime["deleteActiveTimer"]>;
    act(() => { discarded = tab.runtime().deleteActiveTimer(); });
    await waitFor(() => expect(server.release).not.toBeNull());
    server.entry = entry({ id: "newer", description: "Recording elsewhere" });
    await tab.refresh();
    await waitFor(() => expect(tab.runtime().shellData?.activeEntry?.id).toBe("newer"));
    await tab.clearAndType("Newer draft");
    await act(async () => { server.release!(); await discarded; });
    expect(tab.runtime().shellData?.activeEntry?.id).toBe("newer");
    expect(tab.input.value).toBe("Newer draft");
    expect(tab.runtime().timerError).toBe("Discard refused.");
    expect(server.deletes).toEqual(["/api/time-entries/original"]);
  });
});

function detailsChanged(current: TimeEntryRow, expected: Partial<Details>) {
  const tags = (names: string[]) => [...names].map((name) => name.toLowerCase()).sort().join(",");
  return ("categoryId" in expected && (expected.categoryId ?? null) !== (current.categoryId ?? null))
    || ("description" in expected && (expected.description ?? null) !== (current.description ?? null))
    || ("tagNames" in expected && tags(expected.tagNames ?? []) !== tags(current.tagNames ?? []));
}

const CATEGORIES = [
  { id: "work", name: "Work", color: "blue", isPinned: true },
  { id: "coding", name: "Coding", color: "mint", isPinned: true }
];

function categoryFields(categoryId: string | null) {
  const category = CATEGORIES.find((item) => item.id === categoryId) ?? null;
  return { categoryId: category?.id ?? null, categoryName: category?.name ?? null, categoryColor: category?.color ?? null };
}

function tagsFor(names: string[]) {
  return names.map((name) => ({ id: name.toLowerCase(), name, normalizedName: name.toLowerCase() }));
}

function bootstrap(activeEntry: TimeEntryRow | null, selectedDate = "2026-08-17"): BootstrapData {
  const entries = activeEntry ? [activeEntry] : [];
  return {
    activeEntry,
    categories: CATEGORIES,
    categoryUsage: [],
    tags: tagsFor(["Cubic"]).map((tag) => ({ ...tag, usageCount: 1 })),
    taskSuggestions: [],
    entries,
    historyEntries: entries,
    dayEntries: entries,
    weekEntries: entries,
    dateRange: {
      selectedDate,
      dayStart: `${selectedDate}T00:00:00.000Z`,
      dayEnd: "2026-08-18T00:00:00.000Z",
      weekStart: "2026-08-17T00:00:00.000Z",
      weekEnd: "2026-08-24T00:00:00.000Z"
    },
    user: { id: "user" },
    workspace: { id: "workspace" }
  } as unknown as BootstrapData;
}

function entry(overrides: Partial<TimeEntryRow> = {}): TimeEntryRow {
  return {
    id: "041b6dd9",
    ...categoryFields("work"),
    projectId: null,
    projectName: null,
    projectColor: null,
    clientName: null,
    placeId: null,
    placeName: null,
    source: "manual_app",
    confidence: "high",
    reviewStatus: "confirmed",
    description: "BAU",
    startedAt: new Date(Date.now() - 35 * 60_000).toISOString(),
    stoppedAt: null,
    updatedAt: "2026-10-13T06:56:37.000Z",
    durationSeconds: 2_100,
    tagNames: [],
    tags: [],
    ...overrides
  } as TimeEntryRow;
}
