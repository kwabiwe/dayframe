// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapData, TimeEntryRow } from "@/lib/queries";

// Codex r5 on #361 (owner rule, 12 Oct 2026): the command timer's description is always saved
// verbatim. Only an explicit choice from the `@` Activities list removes typed `@` text. These
// tests drive the real AppShellRuntimeProvider (bootstrap hydration, draft reconciliation,
// autosave PATCH and its rollback) against a fake server, so no hidden state can drop a saved
// "@writing".

type Patch = { categoryId: string | null; description: string | null; tagNames: string[]; url?: string };

const server = {
  workspace: "workspace",
  entry: null as TimeEntryRow | null,
  /** The block a Start replaced, as the server last had it. */
  completed: null as TimeEntryRow | null,
  patches: [] as Patch[],
  /** Each PATCH body exactly as sent. */
  sent: [] as Record<string, unknown>[],
  patchUrls: [] as string[],
  patchInits: [] as RequestInit[],
  posts: [] as Record<string, unknown>[],
  /** Stop events: the block each one targeted. */
  stops: [] as string[],
  rejectPatches: false,
  losePatchReplies: 0,
  afterLostPatch: null as (() => void) | null,
  patchReceipts: new Set<string>(),
  rejectStart: false,
  /** The next PATCH or Start waits (the request is recorded) until `release()`. */
  holdNext: null as "patch" | "start" | "bootstrap" | null,
  loseStartReply: false,
  startReceipts: new Map<string, string>(),
  startRequestIds: [] as string[],
  /** Tags the workspace knows besides the running block's. */
  tags: [] as string[],
  release: null as (() => void) | null,
  /** The page that sent the requests is gone: new requests fail and held responses are lost. */
  dead: false,
  /** A held PATCH, once released, never reaches the server (its request was cancelled). */
  dropHeld: false,
  /** A held PATCH had already reached the server: it lands even after the page closed. */
  landsAfterClose: false
};

/** Whether a field the PATCH's edit was based on (`expectedDetails`) has changed since. */
function detailsChanged(current: TimeEntryRow, expected: Partial<Patch>) {
  const tags = (names: string[]) => [...names].map((name) => name.toLowerCase()).sort().join(",");
  return ("categoryId" in expected && (expected.categoryId ?? null) !== (current.categoryId ?? null))
    || ("description" in expected && (expected.description ?? null) !== (current.description ?? null))
    || ("tagNames" in expected && tags(expected.tagNames ?? []) !== tags(current.tagNames ?? []));
}

async function maybeHold(kind: "patch" | "start" | "bootstrap") {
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
    if (server.dead) throw new TypeError("Failed to fetch");
    // As browsers do: a keepalive request over the 64 KiB budget is refused outright.
    if (init?.keepalive && new TextEncoder().encode(String(init.body ?? "")).length > 65_536) {
      throw new TypeError("Failed to fetch: keepalive body too large");
    }
    const reply = (ok: boolean, body: unknown) => ({ ok, status: ok ? 200 : 500, json: async () => body });
    if (url === "/api/timer-state") {
      return reply(true, { activeEntryId: server.entry?.id ?? null, updatedAt: server.entry?.updatedAt ?? null });
    }
    if (url.startsWith("/api/bootstrap")) {
      await maybeHold("bootstrap");
      return reply(true, bootstrap(server.entry));
    }
    if (method === "PATCH" && url.startsWith("/api/time-entries/")) {
      const body = JSON.parse(String(init?.body)) as Partial<Patch> & { expectedDetails?: Partial<Patch>; expectedUpdatedAt?: string };
      const { expectedDetails, expectedUpdatedAt, ...sent } = body;
      // As the route: a version must be an ISO date-time with an offset.
      if (expectedUpdatedAt != null && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(expectedUpdatedAt)) {
        server.sent.push(body);
        server.patchUrls.push(url);
        server.patchInits.push(init ?? {});
        return { ok: false, status: 400, json: async () => ({ error: "Invalid expectedUpdatedAt" }) };
      }
      // Recorded as the details the PATCH asks the block to have: only the fields it sends change
      // (as on the server); the raw request is kept in `sent`.
      const before = server.entry;
      server.patches.push({
        ...(before ? { categoryId: before.categoryId, description: before.description, tagNames: before.tagNames } : {}),
        ...sent
      } as Patch);
      server.sent.push(body);
      server.patchUrls.push(url);
      server.patchInits.push(init ?? {});
      // Only the running block can be patched (an optimistic id is unknown to the server).
      // The running block, or (as the server allows) the block a Stop just completed.
      const target = () => url === `/api/time-entries/${server.entry?.id}` ? "entry" as const
        : url === `/api/time-entries/${server.completed?.id}` ? "completed" as const : null;
      if (!target()) return reply(false, { error: "Not found" });
      const held = server.holdNext === "patch";
      await maybeHold("patch");
      if (held && server.dropHeld) throw new TypeError("Failed to fetch");
      // The page closed while this was held: only a keepalive request outlives it.
      if (held && server.dead && !init?.keepalive && !server.landsAfterClose) throw new TypeError("Failed to fetch: page closed");
      const which = target();
      if (!which) return reply(false, { error: "Not found" });
      const current = server[which]!;
      if (server.rejectPatches) return { ...reply(false, { error: "Rejected" }), status: 422 };
      const commandId = new Headers(init?.headers).get("X-Dayframe-Client-Command-Id");
      const sendPatchReply = (result: object) => {
        if (server.losePatchReplies === 0) return reply(true, result);
        server.losePatchReplies -= 1;
        server.afterLostPatch?.();
        return { ...reply(true, {}), json: async () => { throw new TypeError("Lost the response body"); } };
      };
      if (commandId && server.patchReceipts.has(commandId)) {
        return sendPatchReply({ updatedAt: current.updatedAt, replayed: true, entry: current });
      }
      // As the server: a version written since, or a detail changed since, is refused.
      if ((expectedUpdatedAt && Date.parse(expectedUpdatedAt) !== Date.parse(current.updatedAt))
        || (expectedDetails && detailsChanged(current, expectedDetails))) {
        return { ok: false, status: 409, json: async () => ({ error: "Changed elsewhere", entry: current }) };
      }
      const updatedAt = new Date(Date.parse(current.updatedAt) + 60_000).toISOString();
      server[which] = { ...current, ...sent, updatedAt } as TimeEntryRow;
      if (commandId) server.patchReceipts.add(commandId);
      return sendPatchReply({ updatedAt });
    }
    if (method === "POST" && url === "/api/time-entries") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      server.posts.push(body);
      const command = new Headers(init?.headers).get("X-Dayframe-Client-Command-Id");
      if (command) {
        server.startRequestIds.push(command);
        const receipt = server.startReceipts.get(command);
        if (receipt) return reply(true, { timeEntryId: receipt, duplicate: true });
      }
      await maybeHold("start");
      if (server.rejectStart) return { ...reply(false, { error: "Start rejected" }), status: 422 };
      if (server.entry) server.completed = { ...server.entry, stoppedAt: new Date().toISOString() };
      server.entry = {
        ...(server.entry ?? entry()),
        id: `started-${server.posts.length}`,
        categoryId: (body.categoryId as string | undefined) ?? null,
        description: (body.description as string | undefined) ?? null,
        tagNames: (body.tagNames as string[] | undefined) ?? [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      if (command) server.startReceipts.set(command, server.entry.id);
      if (server.loseStartReply) {
        server.loseStartReply = false;
        return { ...reply(true, {}), json: async () => { throw new TypeError("Lost the response body"); } };
      }
      // As `POST /api/time-entries` does: the processed event, with the started block's id.
      return reply(true, { timeEntryId: server.entry.id });
    }
    if (method === "POST" && url === "/api/events") {
      if (server.dead) throw new TypeError("Failed to fetch");
      const body = JSON.parse(String(init?.body)) as { type?: string; rawPayload?: { targetEntryId?: string } };
      const target = body.rawPayload?.targetEntryId ?? "";
      server.stops.push(target);
      if (body.type !== "timer_stop" || !server.entry || target !== server.entry.id) return reply(false, { error: "Not running" });
      server.completed = {
        ...server.entry,
        stoppedAt: new Date().toISOString(),
        updatedAt: new Date(Date.parse(server.entry.updatedAt) + 60_000).toISOString()
      };
      server.entry = null;
      return reply(true, { timeEntryId: target });
    }
    return reply(false, {});
  })
}));

// These tests wait on the real 650 ms autosave debounce and deferred requests, several times each.
vi.setConfig({ testTimeout: 20_000 });

const { AppShellRuntimeProvider, STOP_WAIT_DEADLINE_MS, useAppShellRuntime } = await import("./AppShellRuntime");
const { PersistentTimerBar } = await import("./PersistentTimerBar");

beforeEach(() => {
  server.workspace = "workspace";
  server.entry = null;
  server.completed = null;
  server.patches = [];
  server.sent = [];
  server.patchUrls = [];
  server.patchInits = [];
  server.posts = [];
  server.stops = [];
  server.holdNext = null;
  server.release = null;
  server.rejectStart = false;
  server.tags = [];
  server.rejectPatches = false;
  server.losePatchReplies = 0;
  server.afterLostPatch = null;
  server.patchReceipts.clear();
  server.dead = false;
  server.loseStartReply = false;
  server.startReceipts.clear();
  server.startRequestIds = [];
  server.dropHeld = false;
  server.landsAfterClose = false;
  initialPageData = null;
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const activitiesOpen = () => screen.queryByRole("listbox", { name: "Activities" }) !== null;

/** The first page's data as the server component hands it over (null: as a later bootstrap). */
let initialPageData: ((data: BootstrapData) => BootstrapData) | null = null;

/** Loads `entry` as the shell does on a page load, then renders the bar. */
async function renderShell(entry: TimeEntryRow | null) {
  server.entry = entry;
  let refresh: () => Promise<unknown> = async () => undefined;
  let stop: () => Promise<unknown> = async () => undefined;
  function Loader() {
    const runtime = useAppShellRuntime();
    refresh = () => runtime.refresh({ force: true });
    stop = () => runtime.stopTimer();
    const { hydrate: load } = runtime;
    useEffect(() => {
      const page = bootstrap(server.entry);
      load(initialPageData ? initialPageData(page) : page);
    }, [load]);
    return runtime.shellData ? <PersistentTimerBar /> : null;
  }
  const { unmount } = render(<AppShellRuntimeProvider><Loader /></AppShellRuntimeProvider>);
  const input = await screen.findByLabelText("Description") as HTMLInputElement;
  // A server copy arriving later (another device started a block, a poll noticed it).
  return { input, unmount, refresh: () => act(async () => { await refresh(); }), stop: () => stop() };
}

function descriptions() {
  return server.patches.map((patch) => patch.description);
}

describe("Codex r5: the saved description can never lose its @words", () => {
  it("loading a running \"Discuss @writing\" never PATCHes it", async () => {
    const { input } = await renderShell(entry({ description: "Discuss @writing" }));
    await waitFor(() => expect(input.value).toBe("Discuss @writing"));
    await wait(1_000);
    expect(server.patches).toEqual([]);
  });

  it("a new block arriving mid-edit keeps its own @words", async () => {
    const { input, refresh } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} more");
    server.entry = entry({ id: "next", description: "Call @writing", updatedAt: "2026-08-17T06:00:00.000Z" });
    await refresh();
    await waitFor(() => expect(input.value).toBe("Call @writing"));
    await wait(1_000);
    for (const description of descriptions()) expect(description).not.toBe("Call");
    expect(server.entry?.description).toBe("Call @writing");
  });

  it("a rejected autosave rolls back to the saved text and nothing strips it afterwards", async () => {
    const { input } = await renderShell(entry({ description: "Discuss @writing" }, ["urgent"]));
    server.rejectPatches = true;
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{Home}@writing {End} @focus #urgent");
    await user.keyboard("{Enter}");
    expect(input.value).toBe("@writing Discuss @writing @focus");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    // The rejected save was the text as shown, never a stripped one.
    expect(server.patches[0]).toMatchObject({ description: "@writing Discuss @writing @focus", tagNames: ["urgent"] });
    await waitFor(() => expect(input.value).toBe("Discuss @writing"));
    server.rejectPatches = false;
    await wait(1_200);
    expect(descriptions()).toEqual(["@writing Discuss @writing @focus"]);
  });

  it("a rejected tag-only autosave restores the saved tags and leaves the description intact", async () => {
    const { input } = await renderShell(entry({ description: "Discuss @writing", tagNames: ["keep"] }, ["keep", "urgent"]));
    server.rejectPatches = true;
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} #urgent{Enter}");
    expect(screen.getByRole("button", { name: "#urgent, remove tag" })).not.toBeNull();
    await screen.findByText("Block details were not saved. Your previous values were restored.");
    expect(server.sent[0]).toMatchObject({ tagNames: ["keep", "urgent"] });
    expect(server.sent[0]).not.toHaveProperty("description");
    expect(screen.getByRole("button", { name: "#keep, remove tag" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: "#urgent, remove tag" })).toBeNull();
    expect(input.value).toBe("Discuss @writing");
  });

  it("undo restores the saved text and it is saved as is", async () => {
    const { input } = await renderShell(entry({ description: "Discuss @writing" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End}{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}");
    expect(input.value).toBe("Discuss ");
    // The browser's undo (historyUndo) puts the text back in one input event.
    fireEvent.change(input, { target: { value: "Discuss @writing" } });
    await user.keyboard("{Escape}");
    await wait(1_000);
    for (const description of descriptions()) expect(description).toContain("@writing");
    expect(server.entry?.description).toBe("Discuss @writing");
  });

  it("select-all and paste saves exactly the pasted text", async () => {
    const { input } = await renderShell(entry({ description: "Discuss @writing" }));
    const user = userEvent.setup();
    await user.click(input);
    input.setSelectionRange(0, input.value.length);
    await user.paste("Discuss @writing later");
    expect(input.value).toBe("Discuss @writing later");
    await waitFor(() => expect(descriptions()).toEqual(["Discuss @writing later"]), { timeout: 2_000 });
  });
});

describe("earlier rounds' repros with the real runtime", () => {
  it("r4: @writing typed before a saved \"Discuss @writing\", End, Escape: nothing is stripped", async () => {
    const { input } = await renderShell(entry({ description: "Discuss @writing" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{Home}@writing {End}");
    // Placing the caret on existing text never opens the list.
    expect(activitiesOpen()).toBe(false);
    await user.keyboard("{Escape}");
    expect(input.value).toBe("@writing Discuss @writing");
    await waitFor(() => expect(descriptions()).toEqual(["@writing Discuss @writing"]), { timeout: 2_000 });
  });

  it("r3: a running \"Discuss @writing\", End, Enter changes nothing", async () => {
    const { input } = await renderShell(entry({ description: "Discuss @writing" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End}");
    expect(activitiesOpen()).toBe(false);
    await user.keyboard("{Enter}");
    await wait(1_000);
    expect(input.value).toBe("Discuss @writing");
    expect(screen.getByRole("button", { name: "Activity: Focus" })).not.toBeNull();
    expect(server.patches).toEqual([]);
  });

  it("r3: idle \"Plan @foc @wri\", Tab picks Writing, Enter starts Writing with \"Plan @foc\"", async () => {
    const { input } = await renderShell(null);
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("Plan @foc @wri{Tab}");
    expect(input.value).toBe("Plan @foc");
    expect(activitiesOpen()).toBe(false);
    await user.click(input);
    await user.keyboard("{End}{Enter}");
    await waitFor(() => expect(server.posts).toHaveLength(1));
    expect(server.posts[0]).toMatchObject({ categoryId: "write", description: "Plan @foc" });
  });

  it("r3: deleting one @word after a pick still starts Writing with the rest as written", async () => {
    const { input } = await renderShell(null);
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("Plan @foc @other @wri{Tab}");
    expect(input.value).toBe("Plan @foc @other");
    await user.click(input);
    await user.keyboard("{End}{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}{Backspace} ");
    expect(input.value).toBe("Plan @foc ");
    await user.click(screen.getByRole("button", { name: "Start a block" }));
    await waitFor(() => expect(server.posts).toHaveLength(1));
    expect(server.posts[0]).toMatchObject({ categoryId: "write", description: "Plan @foc" });
  });
});

describe("autosave and Enter while recording", () => {
  it("Escape closes the list and autosave then sends the text verbatim", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} @wri");
    expect(activitiesOpen()).toBe(true);
    await user.keyboard("{Escape}");
    expect(activitiesOpen()).toBe(false);
    expect(input.value).toBe("Fix bug @wri");
    // Only the edited field is sent, with the value the edit was based on.
    await waitFor(() => expect(server.sent).toEqual([
      { description: "Fix bug @wri", expectedDetails: { description: "Fix bug" }, expectedUpdatedAt: expect.any(String) }
    ]), { timeout: 2_000 });
  });

  it("Enter on the list switches the running activity in place and keeps the rest of the text", async () => {
    const { input } = await renderShell(entry({ description: "Discuss @focus wording" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} @wri");
    expect(optionNames()).toEqual(["Writing"]);
    await user.keyboard("{Enter}");
    expect(input.value).toBe("Discuss @focus wording");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    expect(server.patches[0]).toMatchObject({ categoryId: "write", description: "Discuss @focus wording" });
    // The same block: no Start, no Stop.
    expect(server.posts).toEqual([]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Activity: Writing" })).not.toBeNull());
  });
});

describe("Codex r6: no autosave hold; lists belong to their block", () => {
  it("autosave runs while the list is open (verbatim), and after a pick sends the cleaned text", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} @wri");
    await waitFor(() => expect(descriptions()).toEqual(["Fix bug @wri"]), { timeout: 2_000 });
    expect(activitiesOpen()).toBe(true);
    await user.keyboard("{Enter}");
    expect(input.value).toBe("Fix bug");
    await waitFor(() => expect(server.patches).toHaveLength(2), { timeout: 2_000 });
    expect(server.patches[1]).toMatchObject({ categoryId: "write", description: "Fix bug" });
    expect(server.posts).toEqual([]);
  });

  it("a quick-start switch keeps the outgoing block's edit, even with a list open", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} new @wri");
    await wait(1_000);
    await user.click(screen.getByRole("button", { name: "Start Writing (2)" }));
    await waitFor(() => expect(server.posts).toHaveLength(1), { timeout: 2_000 });
    expect(server.completed?.description).toBe("Fix bug new @wri");
  });

  it("a quick start saves what is typed while the outgoing block's edits are still saving", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} first edit");
    server.holdNext = "patch";
    await user.click(screen.getByRole("button", { name: "Start Writing (2)" }));
    await waitFor(() => expect(server.release).toBeTruthy());
    await user.click(input);
    await user.keyboard("{End} plus private notes");
    expect(server.posts).toEqual([]);
    await act(async () => { server.release!(); });
    await waitFor(() => expect(server.posts).toHaveLength(1), { timeout: 2_000 });
    expect(server.completed?.description).toBe("Fix bug first edit plus private notes");
    await waitFor(() => expect(input.value).toBe(""));
    expect(server.entry?.description ?? "").toBe("");
  });

  it("a quick start refused because the edits could not be saved leaves them on the running block", async () => {
    const { input, stop } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} more");
    server.losePatchReplies = 10;
    await user.click(screen.getByRole("button", { name: "Start Writing (2)" }));
    await waitFor(() => expect(server.losePatchReplies).toBeLessThan(10));
    await wait(1_500);
    expect(server.posts).toEqual([]);
    expect(input.value).toBe("Fix bug more");
    server.losePatchReplies = 0;
    await act(async () => { await stop(); });
    expect(server.completed).toMatchObject({ id: "active", categoryId: "focus", description: "Fix bug more" });
  });

  it("text typed with nothing running goes when the workspace changes", async () => {
    const { input, refresh } = await renderShell(null);
    await userEvent.setup().type(input, "Private consultation 30m");
    await refresh();
    expect(input.value).toBe("Private consultation 30m");
    server.workspace = "workspace-2";
    await refresh();
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("unmounting after the debounce has already saved the edit", async () => {
    const { input, unmount } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} final @wri");
    await wait(1_000);
    unmount();
    expect(descriptions()).toContain("Fix bug final @wri");
    expect(server.entry?.description).toBe("Fix bug final @wri");
  });

  it("a replacement block with the same text never inherits the open list or its pick", async () => {
    const { input, refresh } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} @wri");
    expect(activitiesOpen()).toBe(true);
    server.entry = entry({ id: "next", description: "Fix bug @wri", updatedAt: "2026-08-17T06:00:00.000Z" });
    await refresh();
    expect(input.value).toBe("Fix bug @wri");
    expect(activitiesOpen()).toBe(false);
    await user.keyboard("{Enter}");
    await wait(1_000);
    expect(server.patchUrls.filter((url) => url.endsWith("/next"))).toEqual([]);
    expect(server.entry).toMatchObject({ id: "next", categoryId: "focus", description: "Fix bug @wri" });
    // Typing again in the new block opens its own list.
    await user.keyboard("{Backspace}");
    expect(optionNames()).toEqual(["Writing"]);
  });
});

describe("Codex r7: acknowledgements and handoffs keep newer edits", () => {
  const activityLabel = () => screen.getByRole("button", { name: /^Activity:/ }).getAttribute("aria-label");

  it("a pick while the autosave PATCH is pending survives its acknowledgement", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} @wri");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    expect(server.patches[0]).toMatchObject({ categoryId: "focus", description: "Fix bug @wri" });
    await user.keyboard("{Enter}");
    expect(input.value).toBe("Fix bug");
    await act(async () => { server.release?.(); });
    await waitFor(() => expect(server.patches).toHaveLength(2), { timeout: 2_000 });
    expect(server.patches[1]).toMatchObject({ categoryId: "write", description: "Fix bug" });
    await wait(1_000);
    expect(input.value).toBe("Fix bug");
    expect(server.patches).toHaveLength(2);
    expect(server.entry).toMatchObject({ categoryId: "write", description: "Fix bug" });
  });

  it("a plain edit back to the saved text while a PATCH is pending is kept and saved", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} x");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    await user.keyboard("{Backspace}{Backspace}");
    await act(async () => { server.release?.(); });
    await waitFor(() => expect(descriptions()).toEqual(["Fix bug x", "Fix bug"]), { timeout: 2_000 });
    expect(input.value).toBe("Fix bug");
  });

  it("Tags never reopen on a replacement block's text, and Enter cannot tag it", async () => {
    const { input, refresh } = await renderShell(entry({ description: "Fix bug" }, ["urgent"]));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} #ur");
    expect(screen.queryByRole("listbox", { name: "Tags" })).not.toBeNull();
    server.entry = entry({ id: "next", description: "Call #urgent", updatedAt: "2026-08-17T06:00:00.000Z" }, ["urgent"]);
    await refresh();
    await waitFor(() => expect(input.value).toBe("Call #urgent"));
    expect(screen.queryByRole("listbox", { name: "Tags" })).toBeNull();
    await user.keyboard("{Enter}");
    await wait(1_000);
    expect(server.patchUrls.filter((url) => url.endsWith("/next"))).toEqual([]);
    expect(server.entry).toMatchObject({ id: "next", description: "Call #urgent", tagNames: [] });
  });

  it("a pick while a Start is pending is kept when the real block arrives, and saved to it", async () => {
    const { input } = await renderShell(null);
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("Plan @foc{Tab}");
    expect(input.value).toBe("Plan");
    server.holdNext = "start";
    await user.click(input);
    await user.keyboard("{End}{Enter}");
    await waitFor(() => expect(server.posts).toHaveLength(1));
    expect(server.posts[0]).toMatchObject({ categoryId: "focus", description: "Plan" });
    await user.keyboard(" @wri{Enter}");
    expect(input.value).toBe("Plan");
    expect(activityLabel()).toBe("Activity: Writing");
    await act(async () => { server.release?.(); });
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 3_000 });
    expect(server.patchUrls[0]).toBe("/api/time-entries/started-1");
    expect(server.patches[0]).toMatchObject({ categoryId: "write", description: "Plan" });
    expect(activityLabel()).toBe("Activity: Writing");
    expect(server.posts).toHaveLength(1);
  });

  it("retries a lost Start reply with the same command and leaves one block running", async () => {
    const { input } = await renderShell(null);
    const user = userEvent.setup();
    server.loseStartReply = true;
    await user.click(input);
    await user.keyboard("Plan{Enter}");

    await waitFor(() => expect(server.posts).toHaveLength(2));
    expect(server.posts[0]).toMatchObject({
      description: "Plan",
      startCommand: { userId: "user", workspaceId: "workspace", activeEntryId: null }
    });
    expect(server.posts[1]).toEqual(server.posts[0]);
    expect(server.startRequestIds).toHaveLength(2);
    expect(server.startRequestIds[1]).toBe(server.startRequestIds[0]);
    expect(server.entry).toMatchObject({ id: "started-1", description: "Plan" });
    expect(server.completed).toBeNull();
  });

  it("an activity block change while a Start is pending is kept and saved to the real block", async () => {
    const { input } = await renderShell(null);
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("Plan");
    server.holdNext = "start";
    await user.keyboard("{Enter}");
    await waitFor(() => expect(server.posts).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: /^Activity:/ }));
    await user.click(await screen.findByRole("option", { name: /Writing/ }));
    expect(activityLabel()).toBe("Activity: Writing");
    await act(async () => { server.release?.(); });
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 3_000 });
    expect(server.patches[0]).toMatchObject({ categoryId: "write", description: "Plan" });
    expect(activityLabel()).toBe("Activity: Writing");
  });

  it("a plain edit while a Start is pending is kept and saved to the real block", async () => {
    const { input } = await renderShell(null);
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("Plan");
    server.holdNext = "start";
    await user.keyboard("{Enter}");
    await waitFor(() => expect(server.posts).toHaveLength(1));
    await user.keyboard(" more");
    await act(async () => { server.release?.(); });
    await waitFor(() => expect(descriptions()).toEqual(["Plan more"]), { timeout: 3_000 });
    expect(input.value).toBe("Plan more");
  });
});

describe("Codex r8: a genuine change of block starts completion clean", () => {
  async function rejectedSwitch(saved: string, knownTags: string[] = []) {
    const { input } = await renderShell(entry({ description: saved }, knownTags));
    const user = userEvent.setup();
    server.holdNext = "start";
    server.rejectStart = true;
    await user.click(screen.getByRole("button", { name: "Start Writing (2)" }));
    await waitFor(() => expect(server.posts).toHaveLength(1));
    // The optimistic Writing block is on screen; type the restored block's own text into it.
    await user.click(input);
    await user.keyboard(saved);
    expect(input.value).toBe(saved);
    return { input, user };
  }

  it("a rejected switch does not keep the failed block's Activities list", async () => {
    const { input, user } = await rejectedSwitch("Plan @wri");
    expect(screen.queryByRole("listbox", { name: "Activities" })).not.toBeNull();
    await act(async () => { server.release?.(); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Activity: Focus" })).not.toBeNull());
    expect(input.value).toBe("Plan @wri");
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    await user.keyboard("{Enter}");
    await wait(1_000);
    expect(server.patches).toEqual([]);
    expect(server.entry).toMatchObject({ id: "active", categoryId: "focus", description: "Plan @wri" });
  });

  it("a rejected switch does not keep the failed block's Tags list", async () => {
    const { input, user } = await rejectedSwitch("Plan #urgent", ["urgent"]);
    expect(screen.queryByRole("listbox", { name: "Tags" })).not.toBeNull();
    await act(async () => { server.release?.(); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Activity: Focus" })).not.toBeNull());
    expect(input.value).toBe("Plan #urgent");
    expect(screen.queryByRole("listbox", { name: "Tags" })).toBeNull();
    await user.keyboard("{Enter}");
    await wait(1_000);
    expect(server.patches).toEqual([]);
    expect(server.entry).toMatchObject({ id: "active", description: "Plan #urgent", tagNames: [] });
  });

  it("returning to an earlier block with the same text does not reopen its old list", async () => {
    const { input, refresh } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} @wri");
    expect(screen.queryByRole("listbox", { name: "Activities" })).not.toBeNull();
    const original = server.entry!;
    server.entry = entry({ id: "next", description: "Call", updatedAt: "2026-08-17T06:00:00.000Z" });
    await refresh();
    await waitFor(() => expect(input.value).toBe("Call"));
    server.entry = { ...original, description: "Fix bug @wri", updatedAt: "2026-08-17T07:00:00.000Z" };
    await refresh();
    await waitFor(() => expect(input.value).toBe("Fix bug @wri"));
    expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
    await user.keyboard("{Enter}");
    await wait(1_000);
    expect(server.patches.filter((patch) => patch.categoryId === "write")).toEqual([]);
    expect(server.entry).toMatchObject({ id: "active", categoryId: "focus", description: "Fix bug @wri" });
  });
});

describe("Codex r9: a rejected second Start keeps the first Start's handoff", () => {
  const activityLabel = () => screen.getByRole("button", { name: /^Activity:/ }).getAttribute("aria-label");

  /** Focus / "Plan" started and accepted, its refresh held; a Writing quick start rejected. */
  async function acceptedThenRejected() {
    server.tags = ["urgent"];
    const { input, refresh } = await renderShell(null);
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("Plan @foc{Tab}");
    expect(input.value).toBe("Plan");
    server.holdNext = "bootstrap";
    await user.click(input);
    await user.keyboard("{End}{Enter}");
    await waitFor(() => expect(server.posts).toHaveLength(1));
    await waitFor(() => expect(server.release).not.toBeNull());
    const releaseRefresh = server.release!;
    server.release = null;
    server.rejectStart = true;
    await user.click(screen.getByRole("button", { name: "Start Writing (2)" }));
    await waitFor(() => expect(server.posts).toHaveLength(2));
    await waitFor(() => expect(activityLabel()).toBe("Activity: Focus"));
    expect(input.value).toBe("Plan");
    await user.click(input);
    await user.keyboard("{End}");
    // The held refresh lands (the quick start made it stale, so it is dropped), then the next
    // canonical read (the timer-state poll or the periodic reconcile) brings the real block.
    const handOff = async () => {
      await act(async () => { releaseRefresh(); });
      await refresh();
    };
    return { input, user, handOff };
  }

  it("plain text typed on the restored block survives the first Start's handoff", async () => {
    const { input, user, handOff } = await acceptedThenRejected();
    await user.keyboard(" more");
    await handOff();
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 3_000 });
    expect(server.patchUrls[0]).toBe("/api/time-entries/started-1");
    expect(server.patches[0]).toMatchObject({ categoryId: "focus", description: "Plan more" });
    expect(input.value).toBe("Plan more");
  });

  it("an activity pick on the restored block survives the first Start's handoff", async () => {
    const { input, user, handOff } = await acceptedThenRejected();
    await user.keyboard(" @wri{Enter}");
    expect(activityLabel()).toBe("Activity: Writing");
    await handOff();
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 3_000 });
    expect(server.patches[0]).toMatchObject({ categoryId: "write", description: "Plan" });
    expect(activityLabel()).toBe("Activity: Writing");
    expect(input.value).toBe("Plan");
  });

  it("a tag pick on the restored block survives the first Start's handoff", async () => {
    const { input, user, handOff } = await acceptedThenRejected();
    await user.keyboard(" #urg");
    expect(screen.queryByRole("listbox", { name: "Tags" })).not.toBeNull();
    await user.keyboard("{Enter}");
    expect(input.value).toBe("Plan");
    await handOff();
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 3_000 });
    expect(server.patches[0]).toMatchObject({ categoryId: "focus", description: "Plan", tagNames: ["urgent"] });
  });
});

describe("Codex r10: an accepted Start's real id is known from its POST", () => {
  const activityLabel = () => screen.getByRole("button", { name: /^Activity:/ }).getAttribute("aria-label");

  /** Focus / "Plan" started; `hold` keeps either its POST or (once accepted) its refresh waiting. */
  async function startPlan(hold: "start" | "bootstrap") {
    const shell = await renderShell(null);
    const user = userEvent.setup();
    await user.click(shell.input);
    await user.keyboard("Plan @foc{Tab}");
    server.holdNext = hold;
    await user.click(shell.input);
    await user.keyboard("{End}{Enter}");
    await waitFor(() => expect(server.posts).toHaveLength(1));
    await waitFor(() => expect(server.release).not.toBeNull());
    const release = server.release!;
    server.release = null;
    return { ...shell, user, release: () => act(async () => { release(); }) };
  }

  describe("POST accepted, its refresh held", () => {
    it("autosave saves edits to the real block while it still shows optimistically", async () => {
      const { user } = await startPlan("bootstrap");
      await user.keyboard(" more");
      await waitFor(() => expect(server.patchUrls).toEqual(["/api/time-entries/started-1"]), { timeout: 2_000 });
      expect(server.patches[0]).toMatchObject({ categoryId: "focus", description: "Plan more" });
    });

    it("another device's block arriving supersedes it: no list, no edits written to that block", async () => {
      const { input, user, release, refresh } = await startPlan("bootstrap");
      await user.keyboard(" more @wri");
      expect(screen.queryByRole("listbox", { name: "Activities" })).not.toBeNull();
      server.entry = entry({ id: "device-b", description: "Other", updatedAt: "2026-08-17T06:00:00.000Z" });
      await release();
      await refresh();
      await waitFor(() => expect(input.value).toBe("Other"));
      expect(screen.queryByRole("listbox", { name: "Activities" })).toBeNull();
      await user.keyboard("{Enter}");
      await wait(1_000);
      expect(server.patchUrls.filter((url) => url.endsWith("/device-b"))).toEqual([]);
      expect(server.entry).toMatchObject({ id: "device-b", categoryId: "focus", description: "Other" });
    });

    it("Stop after the debounce stops the real block with its edits", async () => {
      const { user, stop } = await startPlan("bootstrap");
      await user.keyboard(" more");
      await wait(1_000);
      await act(async () => { await stop(); });
      expect(server.stops).toEqual(["started-1"]);
      expect(server.completed).toMatchObject({ id: "started-1", description: "Plan more" });
    });

    it("Stop within the debounce saves the edits to the real block, then stops it", async () => {
      const { user, stop } = await startPlan("bootstrap");
      await user.keyboard(" more");
      await act(async () => { await stop(); });
      expect(server.patchUrls).toContain("/api/time-entries/started-1");
      expect(server.stops).toEqual(["started-1"]);
      expect(server.completed).toMatchObject({ id: "started-1", description: "Plan more" });
    });

    it("a quick-start switch completes the real block with its saved edits", async () => {
      const { user } = await startPlan("bootstrap");
      await user.keyboard(" more");
      await wait(1_000);
      await user.click(screen.getByRole("button", { name: "Start Writing (2)" }));
      await waitFor(() => expect(server.posts).toHaveLength(2));
      expect(server.completed).toMatchObject({ id: "started-1", description: "Plan more" });
      await waitFor(() => expect(activityLabel()).toBe("Activity: Writing"));
    });

    it("a quick start inside the debounce saves the outgoing edits to the real block first", async () => {
      const { user } = await startPlan("bootstrap");
      await user.keyboard(" more");
      await user.click(screen.getByRole("button", { name: "Start Writing (2)" }));
      await waitFor(() => expect(server.posts).toHaveLength(2));
      expect(server.patchUrls).toEqual(["/api/time-entries/started-1"]);
      expect(server.completed).toMatchObject({ id: "started-1", description: "Plan more" });
    });

    it("leaving the shell sends edits still inside the debounce to the real block", async () => {
      const { user, unmount } = await startPlan("bootstrap");
      await user.keyboard(" final");
      unmount();
      await waitFor(() => expect(server.patchUrls).toEqual(["/api/time-entries/started-1"]));
      expect(server.patches[0]).toMatchObject({ description: "Plan final" });
      // The request outlives the page.
      expect(server.patchInits[0]).toMatchObject({ method: "PATCH", keepalive: true });
      expect(server.sent[0]).toEqual({ description: "Plan final", expectedDetails: { description: "Plan" } });
    });
  });

  describe("POST still in flight", () => {
    it("edits wait, then are saved to the real block as soon as the POST returns", async () => {
      const { input, user, release } = await startPlan("start");
      await user.keyboard(" more");
      await wait(1_000);
      expect(server.patches).toEqual([]);
      await release();
      await waitFor(() => expect(server.patchUrls).toEqual(["/api/time-entries/started-1"]));
      expect(server.patches[0]).toMatchObject({ description: "Plan more" });
      expect(input.value).toBe("Plan more");
    });

    it("Stop waits behind the Start, then stops the real block with the edits", async () => {
      const { user, release, stop } = await startPlan("start");
      await user.keyboard(" more");
      let stopped: Promise<unknown> = Promise.resolve();
      act(() => { stopped = stop(); });
      await release();
      await act(async () => { await stopped; });
      expect(server.stops).toEqual(["started-1"]);
      expect(server.completed).toMatchObject({ id: "started-1", description: "Plan more" });
    });

    it("a quick start queues behind the Start; the outgoing real block keeps the edits", async () => {
      const { user, release } = await startPlan("start");
      await user.keyboard(" more");
      await user.click(screen.getByRole("button", { name: "Start Writing (2)" }));
      await release();
      await waitFor(() => expect(server.posts).toHaveLength(2));
      expect(server.completed).toMatchObject({ id: "started-1", description: "Plan more" });
      await waitFor(() => expect(activityLabel()).toBe("Activity: Writing"));
    });

    it("leaving the shell before the POST returns cannot target a block (documented loss)", async () => {
      const { user, unmount, release } = await startPlan("start");
      await user.keyboard(" more");
      unmount();
      await release();
      await wait(300);
      // Nothing was sent to an optimistic id; anything sent went to the real block.
      for (const url of server.patchUrls) expect(url).toBe("/api/time-entries/started-1");
    });
  });
});

function optionNames() {
  // The activity's name (a row may also show a muted "Pinned" marker beside it).
  return within(screen.getByRole("listbox", { name: "Activities" })).queryAllByRole("option")
    .map((option) => option.querySelector(".df-flist-label")?.textContent);
}

describe("Stop never starts a new block (production incident, 13 Oct 2026)", () => {
  // The Go/Stop button used to switch from type="button" to type="submit" when Stop re-rendered
  // it as Start, before the browser's default click action ran: every timer-bar Stop since 1 Sep
  // was followed ~100 ms later by a Start of a junk block. jsdom runs that default action before
  // React re-renders, so the guard here is the invariant itself: never a submit button.
  it("the Go/Stop button is a plain button while recording and while idle", async () => {
    await renderShell(entry());
    const stop = screen.getByRole("button", { name: "Stop recording" }) as HTMLButtonElement;
    expect(stop.type).toBe("button");
    await userEvent.click(stop);
    await waitFor(() => expect(server.stops).toEqual(["active"]));
    const start = await screen.findByRole("button", { name: "Start a block" }) as HTMLButtonElement;
    expect(start.type).toBe("button");
    expect(start.form?.querySelector('button[type="submit"], input[type="submit"]')).toBeNull();
    await wait(800);
    expect(server.posts).toEqual([]);
  });

  it("Start from the button still starts one block with the typed description", async () => {
    const { input } = await renderShell(null);
    await userEvent.type(input, "Plan sprint");
    await userEvent.click(screen.getByRole("button", { name: "Start a block" }));
    await waitFor(() => expect(server.posts).toHaveLength(1));
    expect(server.posts[0]?.description).toBe("Plan sprint");
    expect(server.stops).toEqual([]);
  });
});

describe("Stop and leaving the page never lose a typed description (stability audit WEB-UI-10, WEB-UI-2)", () => {
  const keepalive = () => server.patchInits.map((init) => init.keepalive === true);
  // Any kept record, in either storage (the first version of this fix used localStorage).
  const storedKeys = () => [window.sessionStorage, window.localStorage].flatMap((store) =>
    Object.keys(store).filter((key) => key.startsWith("dayframe:pending-timer-details")).map((key) => ({ store, key })));
  const stored = () => {
    const [first] = storedKeys();
    return first ? first.store.getItem(first.key) : null;
  };
  const stopButton = () => screen.getByRole("button", { name: /^(Stop recording|Stopping…)$/ }) as HTMLButtonElement;

  it("recovers the same autosave receipt after the server commits and the response is lost", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    server.losePatchReplies = 1;
    server.afterLostPatch = () => {
      server.entry = { ...server.entry!, categoryId: "write", categoryName: "Writing", updatedAt: "2026-08-17T05:30:00.000Z" };
    };
    await user.click(input);
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(2), { timeout: 2_000 });

    const commandId = (init: RequestInit) => new Headers(init.headers).get("X-Dayframe-Client-Command-Id");
    expect(commandId(server.patchInits[0]!)).toBeTruthy();
    expect(commandId(server.patchInits[1]!)).toBe(commandId(server.patchInits[0]!));
    expect(server.sent[1]).toEqual(server.sent[0]);
    expect(server.patchReceipts.size).toBe(1);
    expect(input.value).toBe("Fix bug more");
    await screen.findByRole("button", { name: "Activity: Writing" });
    expect(server.entry?.updatedAt).toBe("2026-08-17T05:30:00.000Z");
  });

  it("keeps unconfirmed text after both autosave replies are lost, then saves later typing on Stop", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    server.losePatchReplies = 2;
    await user.click(input);
    await user.keyboard("{End} more");
    await screen.findByText("tocblocs couldn’t confirm the block details. Your edits are still here.", {}, { timeout: 2_000 });
    expect(input.value).toBe("Fix bug more");
    await wait(800);
    expect(server.patches).toHaveLength(2);

    await user.keyboard(" later");
    await user.click(stopButton());
    await waitFor(() => expect(server.completed?.description).toBe("Fix bug more later"), { timeout: 2_000 });
    expect(server.stops).toEqual(["active"]);
  });

  it("keeps typing made after an autosave left when that save fails", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    await user.keyboard(" later");
    server.rejectPatches = true;
    await act(async () => { server.release?.(); });
    server.rejectPatches = false;

    expect(input.value).toBe("Fix bug more later");
    await screen.findByText("Block details were not saved. Your newer edits are still here.");
    await waitFor(() => expect(server.entry?.description).toBe("Fix bug more later"), { timeout: 2_000 });
    expect(server.sent[1]).toMatchObject({
      description: "Fix bug more later",
      expectedDetails: { description: "Fix bug" }
    });
  });

  it("keeps a newer server activity when a pending description save fails", async () => {
    const { input, refresh } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    server.entry = { ...server.entry!, categoryId: "write", categoryName: "Writing", updatedAt: "2026-08-17T05:30:00.000Z" };
    await refresh();
    expect(screen.getByRole("button", { name: "Activity: Writing" })).not.toBeNull();
    server.rejectPatches = true;
    await act(async () => { server.release?.(); });

    expect(input.value).toBe("Fix bug");
    expect(screen.getByRole("button", { name: "Activity: Writing" })).not.toBeNull();
    expect(server.entry.categoryId).toBe("write");
  });

  it("Stop clicked while the autosave PATCH is in flight stops the block with every typed word", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    // Typed after the autosave left, and then Stop at once (inside the next debounce).
    await user.keyboard(" later");
    expect(stopButton().disabled).toBe(false);
    await user.click(stopButton());
    // The press is acknowledged while it waits: same slot, busy and named so.
    expect(stopButton().getAttribute("aria-busy")).toBe("true");
    expect(stopButton().getAttribute("aria-label")).toBe("Stopping…");
    expect(stopButton().className).toContain("is-pending");
    await act(async () => { server.release?.(); });
    await waitFor(() => expect(server.stops).toEqual(["active"]), { timeout: 2_000 });
    expect(descriptions()).toEqual(["Fix bug more", "Fix bug more later"]);
    // The second PATCH was based on the first one's text, so it was not refused as stale.
    expect(server.sent[1]).toEqual({ description: "Fix bug more later", expectedDetails: { description: "Fix bug more" }, expectedUpdatedAt: expect.any(String) });
    expect(server.completed).toMatchObject({ id: "active", description: "Fix bug more later" });
    await wait(1_000);
    // Exactly one Stop, no Start, no PATCH after it.
    expect(server.stops).toEqual(["active"]);
    expect(server.posts).toEqual([]);
    expect(server.patches).toHaveLength(2);
  });

  it("a keyboard Stop (the runtime's stopTimer) during an in-flight autosave waits for it instead of being refused", async () => {
    const { input, stop } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    let outcome: unknown;
    const stopping = stop().then((value) => { outcome = value; });
    await act(async () => { server.release?.(); });
    await act(async () => { await stopping; });
    expect(outcome).toEqual({ ok: true });
    expect(server.stops).toEqual(["active"]);
    expect(server.completed).toMatchObject({ description: "Fix bug more" });
    // Nothing newer was typed, so the Stop sends no second PATCH.
    expect(server.patches).toHaveLength(1);
  });

  it("behind an autosave that never returns, Stop goes ahead after its deadline and carries the text itself", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    await user.keyboard(" later");
    await user.click(stopButton());
    // Pressing again while it waits joins the same Stop.
    await user.click(stopButton());
    expect(stopButton().getAttribute("aria-busy")).toBe("true");
    await waitFor(() => expect(server.stops).toEqual(["active"]), { timeout: 6_000 });
    // Sent against the copy the hung save started from, with every edit since.
    expect(server.sent[1]).toEqual({ description: "Fix bug more later", expectedDetails: { description: "Fix bug" }, expectedUpdatedAt: expect.any(String) });
    expect(server.completed).toMatchObject({ id: "active", description: "Fix bug more later" });
    await screen.findByRole("button", { name: "Start a block" });
    // The hung save finally lands: it is refused (the block moved on), the stopped block does not
    // come back and nothing is shown for it.
    await act(async () => { server.release?.(); });
    await wait(800);
    expect(screen.queryByRole("button", { name: /^(Stop recording|Stopping…)$/ })).toBeNull();
    expect(screen.queryByText(/were not saved/)).toBeNull();
    expect(server.stops).toEqual(["active"]);
    expect(server.posts).toEqual([]);
  });

  it("a revert typed during a hung autosave is the stopped block's final text, even when that save lands after Stop", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} x");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    await user.keyboard("{Backspace}{Backspace}");
    expect(input.value).toBe("Fix bug");
    await user.click(stopButton());
    await waitFor(() => expect(server.stops).toEqual(["active"]), { timeout: 6_000 });
    // The hung "Fix bug x" now commits on the stopped block…
    await act(async () => { server.release?.(); });
    // …and the revert is sent again over it.
    await waitFor(() => expect(server.completed?.description).toBe("Fix bug"), { timeout: 2_000 });
    await wait(500);
    expect(server.completed?.description).toBe("Fix bug");
    expect(screen.queryByText(/changed in another window/)).toBeNull();
    expect(server.stops).toEqual(["active"]);
  });

  it("Codex r4 #1: the first page's Date versions are sent as ISO, before any bootstrap replaces them", async () => {
    initialPageData = (page) => {
      const asDate = (row: TimeEntryRow) => ({ ...row, updatedAt: new Date(row.updatedAt) as unknown as string });
      return {
        ...page,
        activeEntry: page.activeEntry ? asDate(page.activeEntry) : null,
        entries: page.entries.map(asDate),
        dayEntries: page.dayEntries.map(asDate),
        weekEntries: page.weekEntries.map(asDate),
        historyEntries: page.historyEntries.map(asDate)
      };
    };
    server.holdNext = "bootstrap";
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.entry?.description).toBe("Fix bug more"), { timeout: 2_000 });
    expect(server.sent[0]).toMatchObject({ expectedUpdatedAt: "2026-08-17T05:00:00.000Z" });
    expect(input.value).toBe("Fix bug more");
    // A dirty Stop at that version also goes through.
    await user.keyboard(" later");
    await user.click(stopButton());
    await waitFor(() => expect(server.stops).toEqual(["active"]), { timeout: 2_000 });
    expect(server.completed?.description).toBe("Fix bug more later");
    server.release?.();
  });

  it("Codex r4 #2: behind an accepted Start's first details save (no version yet) Stop waits, and its text stays final", async () => {
    const shell = await renderShell(null);
    const user = userEvent.setup();
    await user.click(shell.input);
    await user.keyboard("Plan");
    server.holdNext = "start";
    await user.keyboard("{Enter}");
    await waitFor(() => expect(server.release).not.toBeNull());
    const releaseStart = server.release!;
    server.release = null;
    await user.keyboard(" x");
    // The POST is accepted; the edits made meanwhile go to the real block and that save is held.
    server.holdNext = "patch";
    await act(async () => { releaseStart(); });
    await waitFor(() => expect(server.patchUrls).toEqual(["/api/time-entries/started-1"]), { timeout: 2_000 });
    await user.keyboard("{Backspace}{Backspace}");
    await user.click(stopButton());
    // No deadline bypass past a save without a version.
    await wait(STOP_WAIT_DEADLINE_MS + 800);
    expect(server.stops).toEqual([]);
    expect(stopButton().getAttribute("aria-busy")).toBe("true");
    await act(async () => { server.release?.(); });
    await waitFor(() => expect(server.stops).toEqual(["started-1"]), { timeout: 3_000 });
    expect(server.completed?.description).toBe("Plan");
    // Stop's own write carried the version that first save returned.
    expect(server.sent.at(-1)).toMatchObject({ description: "Plan", expectedUpdatedAt: expect.any(String) });
    await wait(500);
    expect(server.completed?.description).toBe("Plan");
  });

  it("Codex r4 #3: a close-time save survives an unrelated change elsewhere (no version, field-level check only)", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    // Another device switches the activity; this tab has not refreshed.
    server.entry = { ...server.entry!, categoryId: "write", categoryName: "Writing", updatedAt: "2026-08-17T05:30:00.000Z" };
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} more");
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(server.sent[0]).not.toHaveProperty("expectedUpdatedAt");
    await waitFor(() => expect(server.entry).toMatchObject({ description: "Fix bug more", categoryId: "write" }));
  });

  it("Codex r4 #3: a close-time save still refuses a description changed elsewhere", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    server.entry = { ...server.entry!, description: "Changed elsewhere", updatedAt: "2026-08-17T05:30:00.000Z" };
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} more");
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    await wait(300);
    expect(server.entry?.description).toBe("Changed elsewhere");
  });

  const setVisibility = (state: "hidden" | "visible") => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    try {
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    } finally {
      visibility.mockRestore();
    }
  };

  it("Codex r5: a save started by hiding the tab carries the version, so after returning Stop goes past it if it hangs", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} more");
    setVisibility("hidden");
    expect(server.sent[0]).toMatchObject({ description: "Fix bug more", expectedUpdatedAt: "2026-08-17T05:00:00.000Z" });
    expect(keepalive()).toEqual([true]);
    setVisibility("visible");
    await user.click(stopButton());
    await waitFor(() => expect(server.stops).toEqual(["active"]), { timeout: STOP_WAIT_DEADLINE_MS + 1_500 });
    expect(server.completed?.description).toBe("Fix bug more");
    // The hung save lands late and is refused by its version.
    await act(async () => { server.release?.(); });
    await wait(500);
    expect(server.completed?.description).toBe("Fix bug more");
    expect(server.stops).toEqual(["active"]);
  });

  it("Codex r5: Stop behind a version-less page-hide save the tab came back from is bounded, and its text stays final", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} more");
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(server.sent[0]).not.toHaveProperty("expectedUpdatedAt");
    // Restored from the back/forward cache: the save still hangs.
    act(() => { window.dispatchEvent(new Event("pageshow")); });
    await user.keyboard(" later");
    await user.click(stopButton());
    await waitFor(() => expect(server.stops).toEqual(["active"]), { timeout: STOP_WAIT_DEADLINE_MS + 1_500 });
    await act(async () => { server.release?.(); });
    await wait(500);
    expect(server.completed?.description).toBe("Fix bug more later");
    expect(server.stops).toEqual(["active"]);
  });

  it("Codex r3 #1: a revert plus an activity change before Stop stays final when the hung save lands after Stop", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} x");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    await user.keyboard("{Backspace}{Backspace} @wri");
    await user.keyboard("{Enter}");
    expect(input.value).toBe("Fix bug");
    await waitFor(() => expect(screen.getByRole("button", { name: "Activity: Writing" })).not.toBeNull());
    await user.click(stopButton());
    await waitFor(() => expect(server.stops).toEqual(["active"]), { timeout: 6_000 });
    await act(async () => { server.release?.(); });
    await wait(800);
    expect(server.completed).toMatchObject({ description: "Fix bug", categoryId: "write" });
    expect(server.stops).toEqual(["active"]);
  });

  it("Codex r3 #2: a revert before Stop stays final even when the page closes before the hung save lands", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    server.landsAfterClose = true;
    await user.keyboard("{End} x");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    await user.keyboard("{Backspace}{Backspace}");
    await user.click(stopButton());
    await waitFor(() => expect(server.stops).toEqual(["active"]), { timeout: 6_000 });
    // The tab closes; the hung save, already at the server, lands afterwards.
    server.dead = true;
    await act(async () => { server.release?.(); });
    await wait(500);
    expect(server.completed?.description).toBe("Fix bug");
  });

  it("a Stop queued behind an autosave that was refused (409) says the block kept the other change", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    server.entry = { ...server.entry!, description: "Changed elsewhere", updatedAt: "2026-08-17T05:30:00.000Z" };
    await user.click(stopButton());
    await act(async () => { server.release?.(); });
    await waitFor(() => expect(server.stops).toEqual(["active"]), { timeout: 2_000 });
    expect(server.completed).toMatchObject({ description: "Changed elsewhere" });
    await screen.findByText("Stopped. This block was changed in another window or device, so it kept those details.");
  });

  it("a Stop queued behind an autosave that failed says its latest details were not saved", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    server.rejectPatches = true;
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    await user.click(stopButton());
    await act(async () => { server.release?.(); });
    await waitFor(() => expect(server.stops).toEqual(["active"]), { timeout: 2_000 });
    await screen.findByText("Stopped. Its latest details could not be saved, so it kept its previous details.");
  });

  it("pagehide inside the autosave debounce sends the edit at once with keepalive", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} more");
    expect(server.patches).toEqual([]);
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(server.sent).toEqual([{ description: "Fix bug more", expectedDetails: { description: "Fix bug" } }]);
    expect(keepalive()).toEqual([true]);
    await wait(1_000);
    // The debounce does not send it a second time (that copy would be refused as stale), and the
    // kept copy is cleared once the save is acknowledged.
    expect(server.patches).toHaveLength(1);
    expect(server.entry?.description).toBe("Fix bug more");
    expect(input.value).toBe("Fix bug more");
    expect(stored()).toBeNull();
  });

  it("the tab going hidden inside the debounce sends the edit with keepalive", async () => {
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} more");
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    } finally {
      visibility.mockRestore();
    }
    expect(descriptions()).toEqual(["Fix bug more"]);
    expect(keepalive()).toEqual([true]);
    await wait(1_000);
    expect(server.patches).toHaveLength(1);
  });

  /** The tab closes: nothing more leaves it; the next load is a fresh shell on the server's copy. */
  async function reopen(unmount: () => void, options: { freshTab?: boolean } = {}) {
    server.dead = true;
    act(() => unmount());
    await wait(800);
    server.dead = false;
    cleanup();
    // A newly opened tab has none of the closed tab's sessionStorage.
    if (options.freshTab) window.sessionStorage.clear();
    return renderShell(server.entry);
  }

  it("pagehide while an autosave is in flight sends no successor; the next load restores and saves the newer text", async () => {
    const { input, unmount } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    await user.keyboard(" later");
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    // No PATCH checked against the save still in flight (it could be refused before that one lands).
    expect(server.sent).toHaveLength(1);
    expect(stored()).not.toBeNull();
    // The earlier save lands after the page has gone.
    await act(async () => { server.release?.(); });
    const reopened = await reopen(unmount);
    await waitFor(() => expect(reopened.input.value).toBe("Fix bug more later"));
    await waitFor(() => expect(server.entry?.description).toBe("Fix bug more later"), { timeout: 2_000 });
    expect(server.sent.at(-1)).toEqual({ description: "Fix bug more later", expectedDetails: { description: "Fix bug more" }, expectedUpdatedAt: expect.any(String) });
    expect(stored()).toBeNull();
  });

  it("closing during the only pending autosave over the keepalive budget keeps its text, and a reload saves it", async () => {
    const long = "x".repeat(33_000);
    const { input, unmount } = await renderShell(entry({ description: long }));
    server.holdNext = "patch";
    fireEvent.change(input, { target: { value: `${long} more` } });
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    expect(keepalive()).toEqual([false]);
    // Nothing typed since the save left; the page closes and cancels it.
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(stored()).not.toBeNull();
    server.dead = true;
    await act(async () => { server.release?.(); });
    expect(server.entry?.description).toBe(long);
    const reopened = await reopen(unmount);
    await waitFor(() => expect(reopened.input.value).toBe(`${long} more`));
    await waitFor(() => expect(server.entry?.description).toBe(`${long} more`), { timeout: 2_000 });
    expect(stored()).toBeNull();
  });

  it("Codex r3 #3: the only pending autosave survives the tab closing, so a newly opened tab shows it", async () => {
    const { input, unmount } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    expect(keepalive()).toEqual([true]);
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    server.dead = true;
    await act(async () => { server.release?.(); });
    const reopened = await reopen(unmount, { freshTab: true });
    await waitFor(() => expect(server.entry?.description).toBe("Fix bug more"));
    await waitFor(() => expect(reopened.input.value).toBe("Fix bug more"));
  });

  it("after sign-out begins, a page exit keeps nothing", async () => {
    const { beforeSessionChange } = await import("@/lib/session-change");
    const { input } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    await user.keyboard(" later");
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(stored()).not.toBeNull();
    await act(async () => { await beforeSessionChange("session-end", 100); });
    expect(storedKeys()).toEqual([]);
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(storedKeys()).toEqual([]);
    await act(async () => { server.release?.(); });
  });

  it("returns a workspace's unsaved timer text only when the user comes back to its block", async () => {
    const { beforeSessionChange } = await import("@/lib/session-change");
    const original = entry({ description: "Fix bug" });
    const { input, refresh } = await renderShell(original);
    const user = userEvent.setup();
    await user.click(input);
    await user.keyboard("{End} before");
    await act(async () => { await beforeSessionChange("workspace"); });
    expect(stored()).toContain("Fix bug before");
    await user.keyboard(" and after");
    server.workspace = "other";
    server.entry = entry({ id: "other-block", description: "Other workspace block" });
    await refresh();
    await waitFor(() => expect(input.value).toBe("Other workspace block"));
    expect(stored()).toContain("Fix bug before and after");
    expect(descriptions()).not.toContain("Fix bug before and after");

    await act(async () => { await beforeSessionChange("workspace"); });
    server.workspace = "workspace";
    server.entry = original;
    await refresh();
    await waitFor(() => expect(input.value).toBe("Fix bug before and after"));
  });

  it("can still stop with all typed text when a requested workspace switch does not happen", async () => {
    const { beforeSessionChange } = await import("@/lib/session-change");
    const { input, stop } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    await user.keyboard("{End} before");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    await act(async () => { await beforeSessionChange("workspace"); });
    await user.keyboard(" and after");
    const stopping = stop();
    await act(async () => { server.release?.(); await stopping; });
    expect(server.stops).toEqual(["active"]);
    expect(server.completed).toMatchObject({ id: "active", description: "Fix bug before and after" });
    expect(storedKeys()).toEqual([]);
  });

  it("a tab showing one block never clears the text kept for another", async () => {
    const kept = {
      entryId: "other",
      draft: { categoryId: "focus", description: "Kept text", tagNames: [] },
      bases: [{ categoryId: "focus", description: "Before", tagNames: [] }],
      savedAt: Date.now()
    };
    // Kept for user "user", workspace "workspace", block "other".
    window.sessionStorage.setItem("dayframe:pending-timer-details:user:workspace:other", JSON.stringify(kept));
    // The same record where the first version of this fix kept it.
    window.localStorage.setItem("dayframe:pending-timer-details", JSON.stringify(kept));
    await renderShell(entry({ description: "Fix bug" }));
    await wait(800);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(storedKeys()).toHaveLength(2);
  });

  it("the restored text is also saved when the save in flight never reached the server", async () => {
    const { input, unmount } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    server.dropHeld = true;
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    await user.keyboard(" later");
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    server.dead = true;
    await act(async () => { server.release?.(); });
    expect(server.entry?.description).toBe("Fix bug");
    const reopened = await reopen(unmount);
    await waitFor(() => expect(reopened.input.value).toBe("Fix bug more later"));
    await waitFor(() => expect(server.entry?.description).toBe("Fix bug more later"), { timeout: 2_000 });
    expect(stored()).toBeNull();
  });

  it("kept text overtaken by a change made elsewhere is dropped, never written over it", async () => {
    const { input, unmount } = await renderShell(entry({ description: "Fix bug" }));
    const user = userEvent.setup();
    await user.click(input);
    server.holdNext = "patch";
    server.dropHeld = true;
    await user.keyboard("{End} more");
    await waitFor(() => expect(server.patches).toHaveLength(1), { timeout: 2_000 });
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    await act(async () => { server.release?.(); });
    server.entry = { ...server.entry!, description: "Changed elsewhere", updatedAt: "2026-08-17T05:30:00.000Z" };
    const reopened = await reopen(unmount);
    await waitFor(() => expect(reopened.input.value).toBe("Changed elsewhere"));
    await wait(1_000);
    expect(server.entry?.description).toBe("Changed elsewhere");
    expect(stored()).toBeNull();
  });

  it("a description over the keepalive budget autosaves as an ordinary request", async () => {
    const long = "x".repeat(33_000);
    const { input } = await renderShell(entry({ description: long }));
    fireEvent.change(input, { target: { value: `${long}y` } });
    await waitFor(() => expect(server.entry?.description).toBe(`${long}y`), { timeout: 2_000 });
    expect(keepalive()).toEqual([false]);
    expect(input.value).toBe(`${long}y`);
  });

  it("a close-time flush over the keepalive budget is sent without keepalive and the text is kept for the next load", async () => {
    const long = "x".repeat(33_000);
    const { input } = await renderShell(entry({ description: long }));
    fireEvent.change(input, { target: { value: `${long}y` } });
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(keepalive()).toEqual([false]);
    expect(JSON.parse(stored()!)).toMatchObject({ entryId: "active", draft: { description: `${long}y` } });
  });
});

function bootstrap(activeEntry: TimeEntryRow | null): BootstrapData {
  const entries = activeEntry ? [activeEntry] : [];
  return {
    activeEntry,
    categories: [
      { id: "focus", name: "Focus", color: "mint", isPinned: true },
      { id: "write", name: "Writing", color: "blue", isPinned: true }
    ],
    categoryUsage: [],
    tags: [...new Set([...server.tags, ...((activeEntry as (TimeEntryRow & { knownTags?: string[] }) | null)?.knownTags ?? [])])].map((name) => ({
      id: name,
      name,
      normalizedName: name,
      usageCount: 1
    })),
    taskSuggestions: [],
    entries,
    historyEntries: entries,
    dayEntries: entries,
    weekEntries: entries,
    dateRange: {
      selectedDate: "2026-08-17",
      dayStart: "2026-08-17T00:00:00.000Z",
      dayEnd: "2026-08-18T00:00:00.000Z",
      weekStart: "2026-08-17T00:00:00.000Z",
      weekEnd: "2026-08-24T00:00:00.000Z"
    },
    user: { id: "user" },
    workspace: { id: server.workspace }
  } as unknown as BootstrapData;
}

function entry(overrides: Partial<TimeEntryRow> = {}, knownTags: string[] = []): TimeEntryRow {
  return {
    id: "active",
    categoryId: "focus",
    categoryName: "Focus",
    categoryColor: "mint",
    projectId: null,
    projectName: null,
    projectColor: null,
    clientName: null,
    placeId: null,
    placeName: null,
    source: "manual_app",
    confidence: "high",
    reviewStatus: "confirmed",
    description: "Fix bug",
    startedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    stoppedAt: null,
    updatedAt: "2026-08-17T05:00:00.000Z",
    durationSeconds: 1_200,
    tagNames: [],
    tags: [],
    knownTags,
    ...overrides
  } as TimeEntryRow;
}
