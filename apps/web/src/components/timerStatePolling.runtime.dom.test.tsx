// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { StrictMode, useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapData, TimeEntryRow } from "@/lib/queries";
import { TIME_ENTRY_CLIENT_COMMAND_ID_HEADER } from "@dayframe/shared";
import { WEB_TIMER_POLL_SCOPE_HEADER } from "@/lib/timer-state-poll";

// Guard for the web's `/api/timer-state` cadence (30 Oct 2026, `.codex/reference/performance.md`): 10 s
// while visible and focused, 60 s while visible but not focused, none while hidden; one immediate poll
// on focus, on a return to visibility and after the user's own timer actions; failures back off to
// 120 s; one chain only. The old 3 s poll made about 200 requests in a focused 10 minutes.

const server = vi.hoisted(() => ({
  /** Every request, in order, with the fake clock's time. */
  requests: [] as Array<{ at: number; request: string }>,
  timerStateStatus: 200,
  completedRevision: undefined as string | undefined,
  bootstrapRevision: undefined as string | undefined,
  activeEntry: null as TimeEntryRow | null,
  /** The fingerprint the next timer-state answers carry, when it differs from the stored block. */
  fingerprintOverride: null as { activeEntryId: string | null; updatedAt: string | null } | null,
  holdTimerState: false,
  stallNextReadAt: null as "timer headers" | "timer body" | "bootstrap body" | null,
  abortedReads: 0,
  held: [] as Array<() => void>,
  inFlight: 0,
  maxInFlight: 0,
  /** Start POSTs wait to be released, one at a time. */
  holdPosts: false,
  stallStartAttempts: 0,
  stallStopAttempts: 0,
  stopBodies: [] as string[],
  stallStopDetailsAttempts: 0,
  stopDetailsRequests: [] as Array<{ body: string; commandId: string | null }>,
  heldPosts: [] as Array<() => void>,
  /** The next bootstrap waits to be released (it reads the server when released). */
  holdNextBootstrap: false,
  releaseBootstrap: null as (() => void) | null,
  /** Bootstraps that arrive while set answer 500. */
  failBootstraps: false,
  started: 0,
  workspace: "workspace"
}));

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("date=2026-08-17") }));

vi.mock("@/lib/client-auth-fetch", () => ({
  clientFetch: vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    server.requests.push({ at: Date.now(), request: `${method} ${url}` });
    const stall = async (phase: typeof server.stallNextReadAt) => {
      if (!phase || server.stallNextReadAt !== phase) return;
      server.stallNextReadAt = null;
      await new Promise<never>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          server.abortedReads += 1;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    };
    const reply = (status: number, body: unknown, phase?: "timer body" | "bootstrap body") => ({
      ok: status < 300, status, json: async () => {
        if (phase) await stall(phase);
        return body;
      }
    });
    if (url === "/api/timer-state") {
      server.inFlight += 1;
      server.maxInFlight = Math.max(server.maxInFlight, server.inFlight);
      try {
        await stall("timer headers");
        if (server.holdTimerState) await new Promise<void>((resolve) => server.held.push(resolve));
        const fingerprint = server.fingerprintOverride
          ?? { activeEntryId: server.activeEntry?.id ?? null, updatedAt: server.activeEntry?.updatedAt ?? null };
        return reply(server.timerStateStatus, {
          ...fingerprint, completedEntryRevision: server.completedRevision, serverNow: new Date().toISOString(),
          ...(new Headers(init?.headers).get(WEB_TIMER_POLL_SCOPE_HEADER) === "1"
            ? { pollOwner: `${server.workspace}:user-1` } : {})
        }, "timer body");
      } finally {
        server.inFlight -= 1;
      }
    }
    if (url.startsWith("/api/bootstrap")) {
      if (server.failBootstraps) return reply(500, {});
      if (server.holdNextBootstrap) {
        server.holdNextBootstrap = false;
        await new Promise<void>((resolve) => { server.releaseBootstrap = resolve; });
      }
      return reply(200, {
        ...bootstrap(server.activeEntry, server.workspace),
        completedEntryRevision: server.bootstrapRevision ?? server.completedRevision
      }, "bootstrap body");
    }
    if (method === "POST" && url === "/api/time-entries") {
      if (server.stallStartAttempts > 0) {
        server.stallStartAttempts -= 1;
        await new Promise<never>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      if (server.holdPosts) await new Promise<void>((resolve) => server.heldPosts.push(resolve));
      server.started += 1;
      const at = new Date().toISOString();
      server.activeEntry = entry({ id: `started-${server.started}`, startedAt: at, updatedAt: at });
      return reply(200, { timeEntryId: server.activeEntry.id });
    }
    if (method === "PATCH" && url.startsWith("/api/time-entries/")) {
      server.stopDetailsRequests.push({
        body: String(init?.body),
        commandId: new Headers(init?.headers).get(TIME_ENTRY_CLIENT_COMMAND_ID_HEADER)
      });
      if (server.stallStopDetailsAttempts > 0) {
        server.stallStopDetailsAttempts -= 1;
        await new Promise<never>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      return reply(200, { ok: true });
    }
    if (method === "POST" && url === "/api/events") {
      server.stopBodies.push(String(init?.body));
      if (server.stallStopAttempts > 0) {
        server.stallStopAttempts -= 1;
        await new Promise<never>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      server.activeEntry = null;
      return reply(200, { ok: true, results: [] });
    }
    return reply(404, {});
  })
}));

const { AppShellRuntimeProvider, useAppShellRuntime } = await import("./AppShellRuntime");
const { beforeSessionChange } = await import("@/lib/session-change");

let visibility: DocumentVisibilityState = "visible";
let focused = true;
const probe = { runtime: null as ReturnType<typeof useAppShellRuntime> | null };

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  focused = true;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  server.requests = [];
  server.timerStateStatus = 200;
  server.completedRevision = undefined;
  server.bootstrapRevision = undefined;
  server.activeEntry = null;
  server.fingerprintOverride = null;
  server.holdTimerState = false;
  server.stallNextReadAt = null;
  server.abortedReads = 0;
  server.held = [];
  server.inFlight = 0;
  server.maxInFlight = 0;
  server.holdPosts = false;
  server.stallStartAttempts = 0;
  server.stallStopAttempts = 0;
  server.stopBodies = [];
  server.stallStopDetailsAttempts = 0;
  server.stopDetailsRequests = [];
  server.heldPosts = [];
  server.holdNextBootstrap = false;
  server.releaseBootstrap = null;
  server.failBootstraps = false;
  server.started = 0;
  server.workspace = "workspace";
  probe.runtime = null;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.mocked(document.hasFocus).mockRestore();
  delete (document as { visibilityState?: unknown }).visibilityState;
});

function Probe() {
  const runtime = useAppShellRuntime();
  useLayoutEffect(() => {
    probe.runtime = runtime;
  });
  return null;
}

const tree = () => <AppShellRuntimeProvider><Probe /></AppShellRuntimeProvider>;
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const polls = () => server.requests.filter(({ request }) => request === "GET /api/timer-state");
const bootstraps = () => server.requests.filter(({ request }) => request.startsWith("GET /api/bootstrap"));
const TEN_MINUTES = 10 * 60_000;

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
}

function setFocus(next: boolean) {
  focused = next;
  act(() => { window.dispatchEvent(new Event(next ? "focus" : "blur")); });
}

async function mount(ui = tree()) {
  const view = render(ui);
  await advance(10);
  return view;
}

describe("web timer-state polling cadence", () => {
  it("checks a remote completed-block change on reconnect and acknowledges only the applied bootstrap", async () => {
    server.completedRevision = "1";
    await mount();
    await advance(500);
    expect(probe.runtime?.data?.completedEntryRevision).toBe("1");
    const before = bootstraps().length;

    server.completedRevision = "3";
    server.bootstrapRevision = "2";
    act(() => { window.dispatchEvent(new Event("online")); });
    await advance(1);
    expect(bootstraps()).toHaveLength(before + 1);
    expect(probe.runtime?.data?.completedEntryRevision).toBe("2");

    server.bootstrapRevision = undefined;
    await advance(10_000);
    expect(bootstraps()).toHaveLength(before + 2);
    expect(probe.runtime?.data?.completedEntryRevision).toBe("3");
    await advance(10_000);
    expect(bootstraps()).toHaveLength(before + 2);
  });

  it("backs off the focused poll after a minute with unchanged idle state", async () => {
    await mount();
    expect(polls()).toHaveLength(1); // the first poll, at once
    const before = polls().length;
    await advance(TEN_MINUTES);
    const count = polls().length - before;
    expect(count).toBeGreaterThanOrEqual(22);
    expect(count).toBeLessThanOrEqual(25);
  });

  it("shares one active timer probe across two visible tabs for the same owner", async () => {
    const listeners = new Set<PeerChannel>();
    class PeerChannel {
      onmessage?: (event: MessageEvent) => void;
      constructor() { listeners.add(this); }
      postMessage(data: unknown) {
        for (const peer of listeners) {
          if (peer !== this) queueMicrotask(() => peer.onmessage?.({ data } as MessageEvent));
        }
      }
      close() { listeners.delete(this); }
    }
    const activeLocks = new Set<string>();
    const lockDescriptor = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        async request(name: string, _options: unknown, run: (lock: object | null) => unknown) {
          if (activeLocks.has(name)) return run(null);
          activeLocks.add(name);
          try { return await run({ name }); }
          finally { activeLocks.delete(name); }
        }
      }
    });
    vi.stubGlobal("BroadcastChannel", PeerChannel);
    try {
      const at = new Date().toISOString();
      server.activeEntry = entry({ id: "running", startedAt: at, updatedAt: at });
      await mount();
      await mount();
      await advance(10_050); // initial bootstrap supplies both tabs' verified scope
      const before = polls().length;
      await advance(60_000);
      expect(polls().length - before).toBe(6);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      if (lockDescriptor) Object.defineProperty(navigator, "locks", lockDescriptor);
      else Reflect.deleteProperty(navigator, "locks");
    }
  });

  it("polls every 60 s while visible but not focused: about 10 in 10 minutes", async () => {
    focused = false;
    await mount();
    const before = polls().length;
    await advance(TEN_MINUTES);
    const count = polls().length - before;
    expect(count).toBeGreaterThanOrEqual(9);
    expect(count).toBeLessThanOrEqual(11);
  });

  it("never polls while hidden", async () => {
    visibility = "hidden";
    await mount();
    await advance(TEN_MINUTES);
    expect(polls()).toHaveLength(0);
  });

  it("stops on hide, polls at once on a return to visibility and on focus, and follows focus for its interval", async () => {
    await mount();
    await advance(25_000);
    expect(polls()).toHaveLength(3); // 0, 10, 20 s

    setVisibility("hidden");
    await advance(5 * 60_000);
    expect(polls()).toHaveLength(3);

    focused = false; // shown again, behind another window
    setVisibility("visible");
    await advance(10);
    expect(polls()).toHaveLength(4); // at once
    await advance(59_000);
    expect(polls()).toHaveLength(4); // unfocused: the next one is 60 s away
    await advance(1_000);
    expect(polls()).toHaveLength(5);

    await advance(30_000);
    setFocus(true);
    await advance(10);
    expect(polls()).toHaveLength(6); // at once on focus
    await advance(10_000);
    expect(polls()).toHaveLength(7); // focused again: 10 s
  });

  it("polls once after the user's own timer action settles, after its own reload", async () => {
    await mount();
    const pollsBefore = polls().length;
    await act(async () => {
      await probe.runtime!.startTimer({ description: "Writing" });
    });
    await advance(10);
    expect(polls().length - pollsBefore).toBe(1);
    // The confirming poll follows the action's own reload, so it finds nothing new to load.
    const start = server.requests.findIndex(({ request }) => request === "POST /api/time-entries");
    const reload = server.requests.findIndex(({ request }, index) => index > start && request.startsWith("GET /api/bootstrap"));
    const confirm = server.requests.findIndex(({ request }, index) => index > start && request === "GET /api/timer-state");
    expect(reload).toBeGreaterThan(start);
    expect(confirm).toBeGreaterThan(reload);
    const reloadsAfter = bootstraps().length;
    await advance(10);
    expect(bootstraps()).toHaveLength(reloadsAfter);

    // And Stop: one more.
    const beforeStop = polls().length;
    await act(async () => {
      await probe.runtime!.stopTimer();
    });
    await advance(10);
    expect(polls().length - beforeStop).toBe(1);
  });

  it.each([1, 2])("settles a Start after %s stalled delivery attempt(s)", async (attempts) => {
    await mount();
    server.stallStartAttempts = attempts;
    const before = bootstraps().length;
    let pending!: ReturnType<NonNullable<typeof probe.runtime>["startTimer"]>;
    await act(async () => { pending = probe.runtime!.startTimer({ description: "Writing" }); });
    await advance(attempts * 10_000 + 10);

    if (attempts === 1) {
      await expect(pending).resolves.toMatchObject({ ok: true, startedServerId: "started-1" });
      expect(shownId()).toBe("started-1");
    } else {
      await expect(pending).resolves.toMatchObject({ ok: false, error: expect.stringContaining("couldn’t confirm") });
      expect(shownId()).toBeNull();
    }
    expect(server.requests.filter(({ request }) => request === "POST /api/time-entries")).toHaveLength(2);
    expect(bootstraps().length).toBeGreaterThan(before);
  });

  it("abandons a stalled Start when its original workspace is gone", async () => {
    await mount();
    server.stallStartAttempts = 1;
    let pending!: ReturnType<NonNullable<typeof probe.runtime>["startTimer"]>;
    await act(async () => { pending = probe.runtime!.startTimer({ description: "Old workspace" }); });
    server.workspace = "workspace-2";
    phoneStart();
    await act(async () => { await probe.runtime!.refresh({ force: true }); });
    await advance(10_000);

    await expect(pending).resolves.toMatchObject({ ok: false, error: expect.stringContaining("workspace changed") });
    expect(server.requests.filter(({ request }) => request === "POST /api/time-entries")).toHaveLength(1);
    expect(probe.runtime!.shellData?.workspace.id).toBe("workspace-2");
    expect(shownId()).toBe("phone-1");
  });

  it("settles an exact Stop after a stalled delivery and sends the same event", async () => {
    phoneStart();
    await mount();
    expect(shownId()).toBe("phone-1");
    server.stallStopAttempts = 1;
    let pending!: ReturnType<NonNullable<typeof probe.runtime>["stopTimer"]>;
    let result: Awaited<typeof pending> | undefined;
    await act(async () => {
      pending = probe.runtime!.stopTimer();
      void pending.then((outcome) => { result = outcome; });
    });
    await advance(10_010);

    expect(result).toMatchObject({ ok: true });
    expect(server.stopBodies).toHaveLength(2);
    expect(server.stopBodies[1]).toBe(server.stopBodies[0]);
    expect(JSON.parse(server.stopBodies[1])).toMatchObject({
      clientEventId: "web-timer-stop:phone-1", rawPayload: { stopScope: "entry", targetEntryId: "phone-1" }
    });
    expect(shownId()).toBeNull();
  });

  it.each([1, 2])("bounds the detail save before Stop when %s delivery attempt(s) stall", async (attempts) => {
    phoneStart();
    await mount();
    server.stallStopDetailsAttempts = attempts;
    let result: Awaited<ReturnType<NonNullable<typeof probe.runtime>["stopTimer"]>> | undefined;
    await act(async () => {
      probe.runtime!.setTimerDraft((current) => ({ ...current, description: "Unsaved details" }));
    });
    await act(async () => {
      void probe.runtime!.stopTimer().then((outcome) => { result = outcome; });
    });
    expect(server.stopDetailsRequests).toHaveLength(1);
    await advance(attempts * 10_000 + 10);

    expect(server.stopDetailsRequests).toHaveLength(2);
    expect(server.stopDetailsRequests[1]).toEqual(server.stopDetailsRequests[0]);
    expect(server.stopDetailsRequests[0]?.commandId).toBeTruthy();
    if (attempts === 1) {
      expect(result).toEqual({ ok: true });
      expect(server.stopBodies).toHaveLength(1);
    } else {
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("couldn’t confirm") });
      expect(server.stopBodies).toHaveLength(0);
      expect(shownId()).toBe("phone-1");
      expect(probe.runtime?.timerDraft.description).toBe("Unsaved details");
    }
  });

  it("queued actions confirm once, after the last one's own reload, and no poll supersedes that reload (Codex r1 on #637)", async () => {
    await mount();
    await advance(5_000); // mid-way to the next scheduled poll
    server.holdPosts = true;
    let first: Promise<unknown> = Promise.resolve();
    let second: Promise<unknown> = Promise.resolve();
    const actionsFrom = server.requests.length;
    await act(async () => {
      first = probe.runtime!.startTimer({ description: "A" });
      second = probe.runtime!.startTimer({ description: "B" }); // a switch queued behind A
      await vi.advanceTimersByTimeAsync(10);
    });
    // A's POST lands; B's follows; B's reload is held.
    await act(async () => { server.heldPosts.shift()?.(); await vi.advanceTimersByTimeAsync(10); });
    server.holdNextBootstrap = true;
    await act(async () => { server.heldPosts.shift()?.(); await vi.advanceTimersByTimeAsync(10); });
    server.holdPosts = false;
    await act(async () => { server.heldPosts.shift()?.(); await vi.advanceTimersByTimeAsync(10); });
    expect(server.releaseBootstrap).not.toBeNull();
    // Any other reload now fails: one started beside the action's would win and leave the block optimistic.
    server.failBootstraps = true;
    await advance(30_000); // scheduled polls fire meanwhile; their answers (a new block) are set aside
    const during = server.requests.slice(actionsFrom).map(({ request }) => request);
    expect(during.filter((request) => request.startsWith("GET /api/bootstrap"))).toHaveLength(1); // only the held reload
    expect(during.filter((request) => request === "POST /api/time-entries")).toHaveLength(2);

    const pollsBeforeRelease = polls().length;
    server.failBootstraps = false;
    await act(async () => { server.releaseBootstrap?.(); await vi.advanceTimersByTimeAsync(10); });
    await act(async () => { await Promise.all([first, second]); });
    await advance(10);
    // The reload committed: the real block B shows, not an optimistic one.
    expect(probe.runtime!.shellData?.activeEntry?.id).toBe("started-2");
    expect(probe.runtime!.shellData?.activeEntry?.description).toBe("Writing");
    // One confirming poll after it, which finds nothing new to load.
    expect(polls().length - pollsBeforeRelease).toBe(1);
    const reloads = bootstraps().length;
    server.failBootstraps = true;
    await advance(60_000);
    expect(bootstraps()).toHaveLength(reloads);
    expect(probe.runtime!.shellData?.activeEntry?.id).toBe("started-2");
  });

  const shownId = () => probe.runtime!.shellData?.activeEntry?.id ?? null;
  const phoneStart = () => {
    const at = new Date().toISOString();
    server.activeEntry = entry({ id: "phone-1", description: "From the phone", startedAt: at, updatedAt: at });
  };

  it("a newer action's settled reload retires an older one still stalled, so a phone start shows within the unfocused interval (Codex r2 on #637)", async () => {
    await mount();
    server.holdNextBootstrap = true; // A's reload stalls
    let first: Promise<unknown> = Promise.resolve();
    await act(async () => {
      first = probe.runtime!.startTimer({ description: "A" });
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(server.releaseBootstrap).not.toBeNull();
    await act(async () => {
      await probe.runtime!.startTimer({ description: "B" });
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(shownId()).toBe("started-2");

    focused = false;
    phoneStart();
    await advance(61_000);
    expect(shownId()).toBe("phone-1");
    void first;
  });

  it("a workspace switch while an action's reload stalls lets the new workspace's phone timer show (Codex r2 on #637)", async () => {
    await mount();
    server.holdNextBootstrap = true;
    await act(async () => {
      void probe.runtime!.startTimer({ description: "A" });
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(server.releaseBootstrap).not.toBeNull();

    // The switch, as AppShell does it: the session change, then the new workspace's data.
    server.workspace = "workspace-2";
    server.activeEntry = null;
    await act(async () => {
      await beforeSessionChange();
      await probe.runtime!.refresh({ force: true });
    });
    expect(probe.runtime!.shellData?.workspace.id).toBe("workspace-2");

    focused = false;
    phoneStart();
    await advance(61_000);
    expect(shownId()).toBe("phone-1");
    expect(probe.runtime!.shellData?.workspace.id).toBe("workspace-2");
  });

  it("a stalled action stops holding polls off after 30 s", async () => {
    await mount();
    server.holdNextBootstrap = true; // never released
    await act(async () => {
      void probe.runtime!.startTimer({ description: "A" });
      await vi.advanceTimersByTimeAsync(10);
    });
    phoneStart();
    await advance(25_000);
    expect(shownId()).not.toBe("phone-1"); // still set aside: the action's reload may yet land
    await advance(20_000); // past 30 s, and the next 10 s poll
    expect(shownId()).toBe("phone-1");
  });

  it("past the 30 s cap a failed poll reload never discards the action's held reload, and later polls retry (Codex r3 on #637)", async () => {
    await mount();
    server.holdNextBootstrap = true; // Start's own reload, held 41 s
    await act(async () => {
      void probe.runtime!.startTimer({ description: "Writing" });
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(server.releaseBootstrap).not.toBeNull();
    server.failBootstraps = true; // every competing reload answers 500
    const reloadsBefore = bootstraps().length;
    await advance(41_000);
    expect(bootstraps().length).toBeGreaterThan(reloadsBefore); // polls past the cap did try to reload
    server.failBootstraps = false;
    await act(async () => { server.releaseBootstrap?.(); await vi.advanceTimersByTimeAsync(10); });
    expect(shownId()).toBe("started-1"); // the action's successful reload still committed
    await advance(60_000);
    expect(shownId()).toBe("started-1");
  });

  it("a failed poll reload keeps the old fingerprint, so the next poll retries until it loads", async () => {
    await mount();
    server.failBootstraps = true;
    phoneStart();
    await advance(10_000); // a poll sees the change; its reload fails
    expect(shownId()).toBeNull();
    const failed = bootstraps().length;
    await advance(10_000); // the next poll retries the reload
    expect(bootstraps().length).toBeGreaterThan(failed);
    expect(shownId()).toBeNull();
    server.failBootstraps = false;
    await advance(10_000);
    expect(shownId()).toBe("phone-1");
    const loaded = bootstraps().length;
    await advance(30_000); // reconciled: unchanged polls load nothing more
    expect(bootstraps()).toHaveLength(loaded);
  });

  it("a session change while the poll's reload is in flight commits nothing from the old session (Codex r4 on #637)", async () => {
    await mount();
    phoneStart(); // the old session's timer
    server.holdNextBootstrap = true;
    await advance(10_000); // a poll sees the change and its reload is held
    expect(server.releaseBootstrap).not.toBeNull();
    await act(async () => { await beforeSessionChange(); });
    await act(async () => { server.releaseBootstrap?.(); await vi.advanceTimersByTimeAsync(10); });
    expect(shownId()).toBeNull();
  });

  it("an action's poll is deduped with one already in flight", async () => {
    await mount();
    server.holdTimerState = true;
    await advance(10_000); // the scheduled poll, now held
    expect(polls()).toHaveLength(2);
    await act(async () => {
      await probe.runtime!.startTimer({ description: "Writing" });
    });
    await advance(10);
    expect(polls()).toHaveLength(2); // no second request beside the held one
    server.holdTimerState = false;
    await act(async () => { server.held.shift()?.(); await vi.advanceTimersByTimeAsync(10); });
    expect(server.maxInFlight).toBe(1);
  });

  it("backs off 20, 40, 80, 120 s on errors and resets on success", async () => {
    server.timerStateStatus = 503;
    await mount();
    await advance(20_000 + 40_000 + 80_000 + 120_000 + 120_000);
    const times = polls().map(({ at }) => at);
    const gaps = times.slice(1).map((at, index) => at - times[index]);
    expect(gaps).toEqual([20_000, 40_000, 80_000, 120_000, 120_000]);

    server.timerStateStatus = 200;
    await advance(120_000); // this one succeeds
    const afterSuccess = polls().length;
    await advance(10_000);
    expect(polls().length).toBe(afterSuccess + 1); // back to 10 s
  });

  it.each(["timer headers", "timer body", "bootstrap body"] as const)(
    "bounds a stalled read at %s and picks up the other device's timer",
    async (phase) => {
      await mount();
      phoneStart();
      server.stallNextReadAt = phase;
      await advance(10_000);
      expect(server.stallNextReadAt).toBeNull();
      expect(shownId()).toBeNull();
      await advance(15_000);
      expect(server.abortedReads).toBe(1);
      expect(polls()).toHaveLength(2);
      await advance(20_000);
      expect(polls()).toHaveLength(3);
      expect(shownId()).toBe("phone-1");
      await advance(10_000);
      expect(polls()).toHaveLength(4);
    }
  );

  it("runs one chain across rerenders and StrictMode, and none after unmount", async () => {
    const strict = () => <StrictMode>{tree()}</StrictMode>;
    const view = await mount(strict());
    for (let index = 0; index < 5; index += 1) {
      view.rerender(strict());
      await advance(10);
    }
    expect(polls()).toHaveLength(1);
    await advance(60_000);
    expect(polls().length).toBeGreaterThanOrEqual(6);
    expect(polls().length).toBeLessThanOrEqual(8);
    expect(server.maxInFlight).toBe(1);

    view.unmount();
    const atUnmount = polls().length;
    await advance(TEN_MINUTES);
    expect(polls()).toHaveLength(atUnmount);
  });

  it("an account change drops the answer in flight", async () => {
    await mount();
    const reloads = bootstraps().length;
    server.holdTimerState = true;
    await advance(10_000);
    await act(async () => { await beforeSessionChange(); });
    // The held answer says another block runs: from the session left, it must not reload anything.
    server.fingerprintOverride = { activeEntryId: "other-account-block", updatedAt: "2026-10-30T09:00:00.000Z" };
    server.holdTimerState = false;
    await act(async () => { server.held.shift()?.(); await vi.advanceTimersByTimeAsync(10); });
    expect(bootstraps()).toHaveLength(reloads);
    // The chain carries on.
    const before = polls().length;
    await advance(10_000);
    expect(polls()).toHaveLength(before + 1);
  });
});

function bootstrap(activeEntry: TimeEntryRow | null, workspace = "workspace"): BootstrapData {
  const entries = activeEntry ? [activeEntry] : [];
  return {
    viewerTimeZone: null,
    activeEntry,
    categories: [],
    categoryUsage: [],
    tags: [],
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
    user: { id: "user-1", dailyGoalMinutes: 480, weeklyGoalMinutes: 2400, goalsRevision: 1 },
    workspace: { id: workspace },
    workspaces: [{ id: workspace, name: workspace }]
  } as unknown as BootstrapData;
}

function entry(overrides: Partial<TimeEntryRow> = {}): TimeEntryRow {
  return {
    id: "block-1",
    categoryId: null,
    categoryName: null,
    categoryColor: null,
    projectId: null,
    projectName: null,
    projectColor: null,
    clientName: null,
    placeId: null,
    placeName: null,
    source: "manual_app",
    confidence: "high",
    reviewStatus: "confirmed",
    description: "Writing",
    startedAt: new Date().toISOString(),
    stoppedAt: null,
    updatedAt: new Date().toISOString(),
    durationSeconds: 0,
    tagNames: [],
    tags: [],
    ...overrides
  } as TimeEntryRow;
}
