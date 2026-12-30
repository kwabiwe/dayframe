import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  pool: {
    connect: vi.fn()
  },
  getNormalizationContext: vi.fn(),
  getServerLocationRolloutMode: vi.fn(() => "v1")
}));

vi.mock("./db", async () => {
  const actual = await vi.importActual<typeof import("./db")>("./db");
  return {
    ...actual,
    pool: mocks.pool,
    query: mocks.query
  };
});

vi.mock("./queries", () => ({
  getNormalizationContext: mocks.getNormalizationContext
}));

// Its own disposable-PostgreSQL suite covers it; these mocked clients answer only the queries they expect.
vi.mock("./location/timer-trip-clash-service", () => ({
  reconcileTimerTripClashes: vi.fn(async () => 0),
  timerTripChecksEnabled: () => false
}));
vi.mock("./location/location-rollout", () => ({
  getServerLocationRolloutMode: mocks.getServerLocationRolloutMode,
  savedPlaceVisitsOnlyEnabled: () => process.env.DAYFRAME_LOCATION_SAVED_PLACES_ONLY === "1"
}));

const {
  CategoryConflictError,
  QuickStartFullError,
  createCategory,
  createPlace,
  createPlaceFromLearnedPlace,
  createManualEntry,
  createEntity,
  deleteLearnedPlace,
  deletePlace,
  PlaceDeleteBlockedError,
  PlaceDeleteBusyError,
  deleteTimeEntry,
  deleteTimeEntries,
  ensureAutomaticLoggingCategories,
  processActivityEvent,
  reprocessHealthReviewItems,
  resolveLearnedPlaceLocation,
  resolveReviewItem,
  TimerMutationBusyError,
  TimeEntryNotFoundError,
  updateLearnedPlaceStatus,
  updateCategory,
  updateTimeEntry,
  updateTimeEntryDescriptions,
  updatePlace
} = await import("./event-service");
const { automaticCategoryLockKey } = await import("./automatic-category-service");

const session = {
  userId: "00000000-0000-4000-8000-000000000001",
  workspaceId: "00000000-0000-4000-8000-000000000010",
  authMode: "provider" as const,
  scopes: ["app:read", "app:write", "events:write"]
};

describe("category persistence", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getServerLocationRolloutMode.mockReturnValue("v1");
    mocks.getNormalizationContext.mockResolvedValue({
      projects: [],
      categories: [{ id: categoryId(), name: "Focus", color: "lime", isPinned: true }],
      places: [],
      automationRules: []
    });
  });

  it("creates an unpinned category with an automatic tocblocs colour after a scoped duplicate check", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        if (statement.includes("from categories")) return { rows: [] };
        if (statement.includes("insert into categories")) {
          return {
            rows: [{ id: categoryId(), name: values?.[1], color: values?.[2], isPinned: values?.[3] }]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const category = await createCategory({ name: "  Writing  " }, session);

    expect(category).toMatchObject({ name: "Writing", isPinned: false });
    expect(typeof category.color).toBe("string");
    expect(client.query).toHaveBeenCalledWith(
      "select id from workspaces where id = $1 for no key update",
      [session.workspaceId]
    );
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("lower(btrim(name)) = lower($2)"),
      [session.workspaceId, "Writing"]
    );
    // The name lock automatic creation uses, before the workspace lock.
    const statements = client.query.mock.calls.map(([statement]) => String(statement));
    expect(client.query).toHaveBeenCalledWith(
      "select pg_advisory_xact_lock(hashtextextended($1, 0))",
      [automaticCategoryLockKey(session.workspaceId, "writing")]
    );
    expect(statements.findIndex((statement) => statement.includes("pg_advisory_xact_lock")))
      .toBeLessThan(statements.findIndex((statement) => statement.includes("from workspaces")));
    expect(client.query).toHaveBeenCalledWith("commit");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("creates a legacy entities-route activity through the same locked writer", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        if (statement.includes("insert into categories")) {
          return { rows: [{ id: categoryId(), name: values?.[1], color: values?.[2], isPinned: values?.[3] }] };
        }
        if (statement.includes("count(*)")) return { rows: [{ count: "6" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await createEntity("category", { name: "Writing", isPinned: true }, session);

    expect(client.query).toHaveBeenCalledWith(
      "select pg_advisory_xact_lock(hashtextextended($1, 0))",
      [automaticCategoryLockKey(session.workspaceId, "writing")]
    );
    expect(client.query).toHaveBeenCalledWith("select id from workspaces where id = $1 for no key update", [session.workspaceId]);
    // Quick start is full, so the legacy route cannot add a seventh pin either.
    const insert = client.query.mock.calls.find(([statement]) => String(statement).includes("insert into categories"));
    expect(insert?.[1]?.[3]).toBe(false);
  });

  it("rejects an active category name case-insensitively before insert", async () => {
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("from categories")) return { rows: [{ id: categoryId() }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(createCategory({ name: "focus" }, session)).rejects.toBeInstanceOf(CategoryConflictError);

    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into categories"))).toBe(false);
    expect(client.query).toHaveBeenCalledWith("rollback");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("stops the active timer once when a Live Activity event is retried", async () => {
    const targetEntryId = "80000000-0000-4000-8000-000000000001";
    const firstClient = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("client_event_id = $3")) return { rows: [] };
        if (statement.includes("insert into activity_events")) return { rows: [{ id: "event-stop-1" }] };
        if (statement.includes('as "health"')) {
          return { rows: [{ startedAt: new Date("2026-08-06T09:00:00.000Z"), stoppedAt: null, health: false }] };
        }
        if (statement.includes("set stopped_at = $1")) {
          return { rows: [{ id: targetEntryId }], rowCount: 1 };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    const retryClient = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("client_event_id = $3")) return { rows: [{ id: "event-stop-1" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect
      .mockResolvedValueOnce(firstClient)
      .mockResolvedValueOnce(retryClient);
    const stopEvent = {
      source: "shortcut",
      type: "timer_stop",
      occurredAt: new Date("2026-08-06T09:30:00.000Z"),
      clientEventId: "ios-shortcut-stop-1722936600000-event",
      rawPayload: {
        origin: "ios_live_activity",
        stopScope: "entry",
        targetActivityId: "activity-1",
        targetEntryId
      }
    };

    const first = await processActivityEvent(stopEvent, session);
    const retry = await processActivityEvent(stopEvent, session);

    expect(first).toMatchObject({
      eventId: "event-stop-1",
      candidate: { action: "stop_timer" },
      stopOutcome: "stopped",
      timeEntryId: targetEntryId
    });
    expect(retry).toMatchObject({ eventId: "event-stop-1", duplicate: true });
    expect(
      firstClient.query.mock.calls.filter(([statement]) =>
        String(statement).includes("set stopped_at = $1")
      )
    ).toHaveLength(1);
    expect(
      retryClient.query.mock.calls.some(([statement]) => String(statement).includes("set stopped_at = $1"))
    ).toBe(false);
    expect(retryClient.query).toHaveBeenCalledWith("commit");
    expect(firstClient.query).toHaveBeenCalledWith(
      expect.stringContaining("and id = $4"),
      [expect.any(Date), session.workspaceId, session.userId, targetEntryId]
    );
    expect(firstClient.query).toHaveBeenCalledWith(
      "select set_config('lock_timeout', $1, true)",
      ["2s"]
    );
    expect(firstClient.query).toHaveBeenCalledWith(
      "select set_config('statement_timeout', $1, true)",
      ["5s"]
    );
    expect(firstClient.query.mock.calls.some(([statement]) =>
      String(statement).includes("pg_advisory_xact_lock")
    )).toBe(false);
  });

  it("returns a duplicate receipt before opening a transaction", async () => {
    const targetEntryId = "80000000-0000-4000-8000-000000000001";
    mocks.query.mockResolvedValueOnce({
      rows: [{ eventId: "event-fast-duplicate", timeEntryId: targetEntryId }]
    });

    const result = await processActivityEvent({
      source: "mobile_app",
      type: "timer_stop",
      occurredAt: new Date("2026-08-19T09:30:00.000Z"),
      clientEventId: "mobile-timer-stop:fast-duplicate",
      rawPayload: {
        origin: "mobile_timer_stop",
        stopScope: "entry",
        targetEntryId
      }
    }, session);

    expect(result).toMatchObject({
      duplicate: true,
      eventId: "event-fast-duplicate",
      timeEntryId: targetEntryId
    });
    expect(mocks.pool.connect).not.toHaveBeenCalled();
  });

  it("does not let a stale Live Activity stop a newer timer", async () => {
    const oldEntryId = "80000000-0000-4000-8000-000000000001";
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("insert into activity_events")) return { rows: [{ id: "event-stale-stop" }] };
        // The newer timer ended the old block at its start, before this stale Stop was pressed.
        if (statement.includes('as "health"')) {
          return { rows: [{ startedAt: new Date("2026-08-13T13:00:00.000Z"), stoppedAt: new Date("2026-08-13T13:40:00.000Z"), health: false }] };
        }
        if (statement.includes("set stopped_at = $1")) return { rows: [], rowCount: 0 };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent({
      source: "shortcut",
      type: "timer_stop",
      occurredAt: new Date("2026-08-13T13:50:00.000Z"),
      clientEventId: "ios-shortcut-stop-stale",
      rawPayload: {
        origin: "ios_live_activity",
        stopScope: "entry",
        targetActivityId: "activity-old",
        targetEntryId: oldEntryId
      }
    }, session);

    expect(result).toMatchObject({ stopOutcome: "superseded" });
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("for update of te"),
      [session.workspaceId, session.userId, oldEntryId]
    );
    // An end already earlier than the Stop needs no provenance read (Codex r4 on #531).
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes('"personSetEnd"'))).toBe(false);
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("set stopped_at = $1"))).toBe(false);
  });

  it("turns bounded entry-row contention into a retryable timer error", async () => {
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("insert into activity_events")) {
          return { rows: [{ id: "event-busy-stop" }] };
        }
        if (statement.includes('as "health"') || statement.includes("set stopped_at = $1")) {
          throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(processActivityEvent({
      source: "mobile_app",
      type: "timer_stop",
      occurredAt: new Date("2026-08-19T09:30:00.000Z"),
      clientEventId: "mobile-stop-busy",
      rawPayload: {
        origin: "mobile_timer_stop",
        stopScope: "entry",
        targetEntryId: "80000000-0000-4000-8000-000000000001"
      }
    }, session)).rejects.toBeInstanceOf(TimerMutationBusyError);

    expect(client.query).toHaveBeenCalledWith("rollback");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("fails closed for an unscoped Stop from an older iOS App Intent", async () => {
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("insert into activity_events")) return { rows: [{ id: "event-legacy-stop" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent({
      source: "shortcut",
      type: "timer_stop",
      occurredAt: new Date("2026-08-13T13:50:00.000Z"),
      clientEventId: "ios-shortcut-stop-legacy",
      rawPayload: { origin: "ios_app_intent" }
    }, session);

    expect(result).toMatchObject({
      candidate: { action: "record_only" },
      stopOutcome: "ignored_unscoped"
    });
    expect(client.query.mock.calls.some(([statement]) =>
      String(statement).includes("set stopped_at = $1")
    )).toBe(false);
  });

  it("returns the canonical time entry for an idempotent timer-start replay", async () => {
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("client_event_id = $3")) {
          return { rows: [{ id: "event-start-existing" }] };
        }
        if (statement.includes("created_from_event_id = $3")) {
          return { rows: [{ id: "entry-start-canonical" }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent({
      source: "mobile_app",
      type: "timer_start",
      occurredAt: new Date("2026-08-08T06:00:00.000Z"),
      clientEventId: "optimistic-active-timer:offline-replay",
      rawPayload: { origin: "mobile_custom_start_fallback" }
    }, session);

    expect(result).toMatchObject({
      duplicate: true,
      eventId: "event-start-existing",
      timeEntryId: "entry-start-canonical"
    });
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("created_from_event_id = $3"),
      [session.workspaceId, session.userId, "event-start-existing"]
    );
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  // updateCategory runs in one workspace-locked transaction (Blocks 6b-2): the row is read for
  // update, then a rename, a new pin and a restore are checked before the update.
  function updateClient({
    current = { name: "Focus", isPinned: false, isArchived: false } as { name: string; isPinned: boolean; isArchived: boolean; starterKey?: string | null } | null,
    duplicate = false,
    starterTaken = false,
    pinned = 0,
    updated = { id: categoryId(), name: "Focus", color: "lime", isPinned: true, icon: null, starterKey: null } as Record<string, unknown>,
    updateError = null as Error | null
  } = {}) {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes('is_archived as "isArchived"')) return { rows: current ? [{ starterKey: null, ...current }] : [] };
        if (statement.startsWith('select name, starter_key as "starterKey" from categories')) {
          return { rows: current ? [{ name: current.name, starterKey: current.starterKey ?? null }] : [] };
        }
        if (statement.includes("starter_key = $3")) return { rows: starterTaken ? [{ id: "other" }] : [] };
        if (statement.includes("id <> $2") && statement.includes("lower(btrim(name))")) return { rows: duplicate ? [{ id: "other" }] : [] };
        if (statement.includes("count(*)")) return { rows: [{ count: String(pinned) }] };
        if (statement.includes("update categories")) {
          if (updateError) throw updateError;
          return { rows: [updated] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);
    return client;
  }
  const updateCall = (client: ReturnType<typeof updateClient>) =>
    client.query.mock.calls.find(([statement]) => String(statement).includes("update categories"));

  it("updates or clears an activity icon without touching other fields", async () => {
    const first = updateClient();
    await updateCategory(categoryId(), { icon: "focus" }, session);
    const second = updateClient();
    await updateCategory(categoryId(), { icon: null }, session);

    expect(String(updateCall(first)?.[0])).toContain("icon = case when $9 then $10 else icon end");
    expect(updateCall(first)?.[1]).toEqual([categoryId(), session.workspaceId, false, null, false, null, false, false, true, "focus", false, false, false, true]);
    expect(updateCall(second)?.[1]).toEqual([categoryId(), session.workspaceId, false, null, false, null, false, false, true, null, false, false, false, true]);
    expect(first.query).toHaveBeenCalledWith("select id from workspaces where id = $1 for no key update", [session.workspaceId]);
    expect(first.query).toHaveBeenCalledWith("commit");
    expect(first.release).toHaveBeenCalledOnce();
  });

  it("switches Counts toward goal only when the request names it (UIA-043)", async () => {
    const off = updateClient();
    await updateCategory(categoryId(), { countsTowardGoal: false }, session);
    expect(String(updateCall(off)?.[0])).toContain("counts_toward_goal = case when $13 then $14 else counts_toward_goal end");
    expect(String(updateCall(off)?.[0])).toContain('counts_toward_goal as "countsTowardGoal"');
    expect((updateCall(off)?.[1] as unknown[]).slice(12)).toEqual([true, false]);

    const on = updateClient();
    await updateCategory(categoryId(), { countsTowardGoal: true }, session);
    expect((updateCall(on)?.[1] as unknown[]).slice(12)).toEqual([true, true]);

    const rename = updateClient();
    await updateCategory(categoryId(), { name: "Deep work" }, session);
    expect((updateCall(rename)?.[1] as unknown[]).slice(12, 13)).toEqual([false]);
  });

  it("persists pin and unpin state to the categories.is_pinned column", async () => {
    const pin = updateClient({ pinned: 2 });
    const result = await updateCategory(categoryId(), { isPinned: true }, session);
    expect(result?.isPinned).toBe(true);
    expect(String(updateCall(pin)?.[0])).toContain("is_pinned = case when $11 then false when $7 then $8 else is_pinned end");
    expect(updateCall(pin)?.[1]).toEqual([categoryId(), session.workspaceId, false, null, false, null, true, true, false, null, false, false, false, true]);

    const unpin = updateClient({ current: { name: "Focus", isPinned: true, isArchived: false }, updated: { id: categoryId(), isPinned: false } });
    await updateCategory(categoryId(), { isPinned: false }, session);
    expect((updateCall(unpin)?.[1] as unknown[] | undefined)?.slice(6, 8)).toEqual([true, false]);
    // Unpinning never counts quick start.
    expect(unpin.query.mock.calls.some(([statement]) => String(statement).includes("count(*)"))).toBe(false);
  });

  it("refuses a seventh pin, but lets an already-pinned activity be edited", async () => {
    const full = updateClient({ pinned: 6 });
    await expect(updateCategory(categoryId(), { isPinned: true }, session)).rejects.toBeInstanceOf(QuickStartFullError);
    expect(updateCall(full)).toBeUndefined();
    expect(full.query).toHaveBeenCalledWith("rollback");
    expect(full.release).toHaveBeenCalledOnce();

    const alreadyPinned = updateClient({ current: { name: "Focus", isPinned: true, isArchived: false }, pinned: 7 });
    await updateCategory(categoryId(), { name: "Deep focus", isPinned: true }, session);
    expect(updateCall(alreadyPinned)).toBeDefined();
  });

  it("refuses a rename to another active activity's name, in any case", async () => {
    const taken = updateClient({ duplicate: true });
    await expect(updateCategory(categoryId(), { name: "writing" }, session)).rejects.toBeInstanceOf(CategoryConflictError);
    expect(updateCall(taken)).toBeUndefined();
    expect(taken.query).toHaveBeenCalledWith(expect.stringContaining("id <> $2"), [session.workspaceId, categoryId(), "writing"]);
    expect(taken.query).toHaveBeenCalledWith("rollback");
  });

  it("restores an archived activity unpinned, after the same name check", async () => {
    const restore = updateClient({ current: { name: "Pottery", isPinned: false, isArchived: true }, updated: { id: categoryId(), name: "Pottery", isPinned: false } });
    const result = await updateCategory(categoryId(), { isArchived: false }, session);
    expect(result).toMatchObject({ name: "Pottery", isPinned: false });
    expect(String(updateCall(restore)?.[0])).toContain("is_archived = case when $11 then false else is_archived end");
    expect(updateCall(restore)?.[1]?.[10]).toBe(true);
    expect(restore.query).toHaveBeenCalledWith(expect.stringContaining("id <> $2"), [session.workspaceId, categoryId(), "Pottery"]);

    const clash = updateClient({ current: { name: "Pottery", isPinned: false, isArchived: true }, duplicate: true });
    await expect(updateCategory(categoryId(), { isArchived: false }, session)).rejects.toBeInstanceOf(CategoryConflictError);
    expect(updateCall(clash)).toBeUndefined();
  });

  it("restores unpinned even when the request also asks for a pin, without counting quick start", async () => {
    const restore = updateClient({ current: { name: "Pottery", isPinned: true, isArchived: true }, pinned: 6, updated: { id: categoryId(), name: "Pottery", isPinned: false } });
    const result = await updateCategory(categoryId(), { isArchived: false, isPinned: true }, session);
    expect(result).toMatchObject({ isPinned: false });
    expect(restore.query.mock.calls.some(([statement]) => String(statement).includes("count(*)"))).toBe(false);
    // $11 (restoring) wins over $7/$8 (the requested pin).
    expect(updateCall(restore)?.[1]?.slice(6, 8)).toEqual([true, true]);
    expect(updateCall(restore)?.[1]?.[10]).toBe(true);
  });

  it("restores a starter whose key a recreated starter now holds as a plain activity", async () => {
    const collide = updateClient({ current: { name: "Sleep", isPinned: false, isArchived: true, starterKey: "sleep" }, starterTaken: true });
    await updateCategory(categoryId(), { isArchived: false }, session);
    expect(String(updateCall(collide)?.[0])).toContain("starter_key = case when $12 then null else starter_key end");
    expect(updateCall(collide)?.[1]?.[11]).toBe(true);

    const free = updateClient({ current: { name: "Sleep", isPinned: false, isArchived: true, starterKey: "sleep" } });
    await updateCategory(categoryId(), { isArchived: false }, session);
    expect(updateCall(free)?.[1]?.[11]).toBe(false);
  });

  it("takes name locks (sorted), then the workspace, then the activity row without blocking key-share", async () => {
    const advisory = (client: ReturnType<typeof updateClient>) => client.query.mock.calls
      .filter(([statement]) => String(statement).includes("pg_advisory_xact_lock"))
      .map(([, values]) => (values as unknown[])[0]);
    const order = (client: ReturnType<typeof updateClient>) => client.query.mock.calls.map(([statement]) => String(statement));

    const rename = updateClient();
    await updateCategory(categoryId(), { name: "Health" }, session);
    expect(advisory(rename)).toEqual([automaticCategoryLockKey(session.workspaceId, "health")]);
    const statements = order(rename);
    const lockAt = statements.findIndex((statement) => statement.includes("pg_advisory_xact_lock"));
    const workspaceAt = statements.findIndex((statement) => statement.includes("from workspaces"));
    const rowAt = statements.findIndex((statement) => statement.includes('is_archived as "isArchived"'));
    expect(lockAt).toBeLessThan(workspaceAt);
    expect(workspaceAt).toBeLessThan(rowAt);
    expect(statements[rowAt]).toContain("for no key update");

    // A restore locks its own name and its starter's name, in the starters route's order.
    const restore = updateClient({ current: { name: "Bedtime", isPinned: false, isArchived: true, starterKey: "sleep" } });
    await updateCategory(categoryId(), { isArchived: false }, session);
    expect(advisory(restore)).toEqual([
      automaticCategoryLockKey(session.workspaceId, "bedtime"),
      automaticCategoryLockKey(session.workspaceId, "sleep")
    ]);

    // A pin or icon change checks no name and takes no name lock.
    const pin = updateClient();
    await updateCategory(categoryId(), { isPinned: true }, session);
    expect(advisory(pin)).toEqual([]);
  });

  it("treats an archived activity as not found for anything but a restore", async () => {
    const archived = updateClient({ current: { name: "Pottery", isPinned: false, isArchived: true } });
    expect(await updateCategory(categoryId(), { name: "Clay" }, session)).toBeNull();
    expect(updateCall(archived)).toBeUndefined();
    const missing = updateClient({ current: null });
    expect(await updateCategory(categoryId(), { isArchived: false }, session)).toBeNull();
    expect(missing.query).toHaveBeenCalledWith("rollback");
  });

  it("does not silently reload categories as unpinned when the pin column is missing", async () => {
    const client = updateClient({
      updateError: Object.assign(new Error('column "is_pinned" does not exist'), { code: "42703" })
    });
    await expect(updateCategory(categoryId(), { isPinned: false }, session)).rejects.toThrow(/categories\.is_pinned/);
    expect(client.query).toHaveBeenCalledWith("rollback");
  });

  it("creates the activity unpinned when quick start is already full", async () => {
    const inserts: unknown[][] = [];
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        if (statement.includes("count(*)")) return { rows: [{ count: "6" }] };
        if (statement.includes("from categories")) return { rows: [] };
        if (statement.includes("insert into categories")) {
          inserts.push(values ?? []);
          return { rows: [{ id: categoryId(), name: values?.[1], color: values?.[2], isPinned: values?.[3] }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);
    const category = await createCategory({ name: "Piano", isPinned: true }, session);
    expect(category).toMatchObject({ name: "Piano", isPinned: false });
    expect(inserts[0][3]).toBe(false);
  });

  it("stores a chosen activity icon when creating a category and ignores unknown keys", async () => {
    const inserts: unknown[][] = [];
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        if (statement.includes("from categories")) return { rows: [] };
        if (statement.includes("insert into categories")) {
          inserts.push(values ?? []);
          return { rows: [{ id: categoryId(), name: values?.[1], color: values?.[2], isPinned: values?.[3], icon: values?.[4], starterKey: null }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValue(client);

    const garden = await createCategory({ name: "Garden", icon: "garden" }, session);
    await createCategory({ name: "Mystery", icon: "not-an-icon" }, session);

    expect(garden).toMatchObject({ icon: "garden", starterKey: null });
    expect(inserts[0][4]).toBe("garden");
    expect(inserts[1][4]).toBeNull();
    expect(String(client.query.mock.calls.find(([statement]) => String(statement).includes("insert into categories"))?.[0]))
      .toContain('returning id, name, color, is_pinned as "isPinned", icon, starter_key as "starterKey"');
  });

  it("stores Counts toward goal on create, counting by default (UIA-043)", async () => {
    const inserts: unknown[][] = [];
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        if (statement.includes("from categories")) return { rows: [] };
        if (statement.includes("insert into categories")) {
          inserts.push(values ?? []);
          return { rows: [{ id: categoryId(), name: values?.[1], countsTowardGoal: values?.[5] }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValue(client);

    await createCategory({ name: "Garden" }, session);
    const nap = await createCategory({ name: "Nap", countsTowardGoal: false }, session);
    // A new activity named Sleep starts off unless the request says otherwise.
    await createCategory({ name: " sleep " }, session);
    await createCategory({ name: "Sleep", countsTowardGoal: true }, session);

    expect(String(client.query.mock.calls.find(([statement]) => String(statement).includes("insert into categories"))?.[0]))
      .toContain("is_pinned, icon, counts_toward_goal)");
    expect(inserts[0][5]).toBe(true);
    expect(inserts[1][5]).toBe(false);
    expect(nap).toMatchObject({ countsTowardGoal: false });
    expect(inserts[2][5]).toBe(false);
    expect(inserts[3][5]).toBe(true);
  });

  it("creates missing automatic logging categories and reuses existing names case-insensitively", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        if (statement.includes("from categories")) {
          const name = values?.[1];
          if (name === "Health") return { rows: [{ id: healthCategoryId() }] };
          return { rows: [] };
        }
        if (statement.includes("insert into categories")) {
          const name = values?.[1];
          if (name === "Sleep") return { rows: [{ id: sleepCategoryId() }] };
          if (name === "Commute") return { rows: [{ id: commuteCategoryId() }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const categories = await ensureAutomaticLoggingCategories(
      ["sleep", "health", "commute", "commute"],
      session
    );

    expect(categories).toEqual([
      { id: sleepCategoryId(), name: "Sleep", color: "blue-bold", icon: "sleep", starterKey: "sleep", countsTowardGoal: false },
      { id: healthCategoryId(), name: "Health", color: "moss", icon: "health", starterKey: null, countsTowardGoal: true },
      { id: commuteCategoryId(), name: "Commute", color: "graphite", icon: "commute", starterKey: "commute", countsTowardGoal: true }
    ]);
    expect(
      client.query.mock.calls.filter(([statement]) =>
        String(statement).includes("insert into categories")
      )
    ).toHaveLength(2);
    // Locks are taken alphabetically whatever order the caller asked, matching the starters route.
    expect(
      client.query.mock.calls
        .filter(([statement]) => String(statement).includes("pg_advisory_xact_lock"))
        .map(([, values]) => String((values as unknown[])[0]).split(":").pop())
    ).toEqual(["commute", "health", "sleep"]);
    expect(client.query).toHaveBeenCalledWith("commit");
    expect(client.release).toHaveBeenCalled();
  });

  it("closes an existing active timer before inserting a category-only replacement", async () => {
    const occurredAt = new Date("2026-07-05T09:30:00.000Z");
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("as available")) return { rows: [{ available: true }] };
        if (statement.includes("for update")) {
          return { rows: [{ id: "active-1", startedAt: "2026-07-05T09:00:00.000Z" }] };
        }
        if (statement.includes("insert into activity_events")) return { rows: [{ id: "event-1" }] };
        if (statement.includes("insert into time_entries")) return { rows: [{ id: "entry-1" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent(
      {
        source: "manual_app",
        type: "timer_start",
        occurredAt,
        categoryId: categoryId()
      },
      session
    );

    expect(result.timeEntryId).toBe("entry-1");

    const closeActiveCall = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("set stopped_at = $1")
    );
    expect(closeActiveCall?.[1]).toEqual([occurredAt, session.workspaceId, session.userId]);

    const insertEntryCall = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into time_entries")
    );
    expect(insertEntryCall?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      null,
      categoryId(),
      null,
      "manual_app",
      "high",
      null,
      occurredAt,
      null,
      "event-1"
    ]);
    expect(client.release).toHaveBeenCalled();
  });

  it("never stores the server-only Review decision keys from a client event payload (E1)", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("insert into activity_events")) return { rows: [{ id: "event-forged" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(
      {
        source: "location_learning",
        type: "unknown_stay",
        occurredAt: new Date("2026-07-05T09:30:00.000Z"),
        description: "Lunch with friends",
        rawPayload: {
          durationMinutes: 45,
          dayframeReviewDecision: { ownerAuthoredDescription: true },
          reviewSuggestedTitles: ["Something else"]
        }
      },
      session
    );

    const insertEventCall = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into activity_events")
    );
    const storedPayload = JSON.parse(String((insertEventCall?.[1] as unknown[])[8]));
    expect(storedPayload).toEqual({ durationMinutes: 45 });
  });

  it("creates a review-only commute candidate from location learning", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("from categories")) return { rows: [] };
        if (statement.includes("insert into categories")) return { rows: [{ id: commuteCategoryId() }] };
        if (statement.includes("insert into activity_events")) return { rows: [{ id: "event-commute" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent(
      {
        source: "location_learning",
        type: "commute_detected",
        occurredAt: new Date("2026-07-06T08:25:00.000Z"),
        rawPayload: {
          fromPlaceName: "Home",
          toPlaceName: "Gym",
          startedAt: "2026-07-06T08:00:00.000Z",
          stoppedAt: "2026-07-06T08:25:00.000Z"
        }
      },
      session
    );

    expect(result.candidate).toMatchObject({
      action: "create_review_item",
      reviewStatus: "needs_review",
      categoryId: commuteCategoryId(),
      title: "Possible commute from Home to Gym"
    });
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into time_entries"))).toBe(false);
    const reviewInsert = client.query.mock.calls.find(([statement]) => String(statement).includes("insert into review_items"));
    expect(reviewInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      "event-commute",
      "commute_detected_suggestion",
      "Possible commute from Home to Gym",
      null,
      commuteCategoryId(),
      null,
      "2026-07-06T08:00:00.000Z",
      "2026-07-06T08:25:00.000Z",
      "medium",
      "Commute learning found movement between places, but an uncertain endpoint keeps it review-first.",
      null
    ]);
  });

  it.each(["v2_shadow", "v2_review", "v2_enabled"] as const)(
    "retains queued legacy location evidence without emitting semantics in %s",
    async (mode) => {
      mocks.getServerLocationRolloutMode.mockReturnValue(mode);
      const client = {
        query: vi.fn(async (statement: string) =>
          statement.includes("insert into activity_events")
            ? { rows: [{ id: "event-legacy-location" }] }
            : { rows: [] }
        ),
        release: vi.fn()
      };
      mocks.pool.connect.mockResolvedValueOnce(client);

      const result = await processActivityEvent({
        source: "location_learning",
        type: "commute_detected",
        occurredAt: new Date("2026-09-07T06:13:00.000Z"),
        clientEventId: `legacy-commute-${mode}`,
        rawPayload: {
          provider: "expo_location",
          startedAt: "2026-09-07T06:02:00.000Z",
          stoppedAt: "2026-09-07T06:13:00.000Z"
        }
      }, session);

      expect(result.candidate).toMatchObject({
        action: "record_only",
        reviewStatus: "confirmed"
      });
      expect(result.candidate.reason).toContain("V2 is authoritative");
      expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into review_items"))).toBe(false);
      expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into time_entries"))).toBe(false);
    }
  );

  it.each([null, new Date("2026-07-06T08:01:00Z"), new Date("2026-07-06T08:00:00Z")])("honours the trip opt-in timestamp for legacy saved-place commutes (%s)", async (optedInAt) => {
    mocks.getNormalizationContext.mockResolvedValueOnce({
      projects: [],
      categories: [{ id: commuteCategoryId(), name: "Commute", color: "sky", isPinned: true }],
      places: [
        {
          id: placeId("home"),
          name: "Home",
          radiusMeters: 100,
          priority: 10,
          defaultProjectId: null,
          defaultCategoryId: null,
          defaultActivityDescription: null,
          autoStart: false
        },
        {
          id: placeId("work"),
          name: "Work",
          radiusMeters: 100,
          priority: 8,
          defaultProjectId: null,
          defaultCategoryId: null,
          defaultActivityDescription: null,
          autoStart: false
        }
      ],
      automationRules: []
    });
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("trip_auto_log_opted_in_at")) return { rows: [{ value: optedInAt }] };
        if (statement.includes("from time_entries")) return { rows: [] };
        if (statement.includes("insert into activity_events")) return { rows: [{ id: "event-commute" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent(
      {
        source: "location_learning",
        type: "commute_detected",
        occurredAt: new Date("2026-07-06T08:25:00.000Z"),
        rawPayload: {
          fromPlaceId: placeId("home"),
          fromPlaceName: "Home",
          toPlaceId: placeId("work"),
          toPlaceName: "Work",
          startedAt: "2026-07-06T08:00:00.000Z",
          stoppedAt: "2026-07-06T08:25:00.000Z",
          reviewFirst: false
        }
      },
      session
    );

    if (optedInAt?.toISOString() !== "2026-07-06T08:00:00.000Z") {
      expect(result.candidate).toMatchObject({ action: "create_review_item", reviewStatus: "needs_review" });
      expect(client.query.mock.calls.some(([statement]) => statement.includes("insert into time_entries"))).toBe(false);
      return;
    }

    expect(result.candidate).toMatchObject({
      action: "create_time_entry",
      reviewStatus: "confirmed",
      categoryId: commuteCategoryId(),
      title: "Commute"
    });
    const entryInsert = client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"));
    expect(entryInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      null,
      commuteCategoryId(),
      null,
      "location_learning",
      "medium_high",
      null,
      "2026-07-06T08:00:00.000Z",
      "2026-07-06T08:25:00.000Z",
      "event-commute"
    ]);
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into review_items"))).toBe(false);
  });

  it("records a weak learned-place event without surfacing or upserting it", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("insert into activity_events")) return { rows: [{ id: "event-learned" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent(
      {
        source: "location_learning",
        type: "learned_place_visit",
        occurredAt: new Date("2026-07-06T09:24:00.000Z"),
        description: "Regular place near 51.610, -0.220",
        rawPayload: {
          candidateName: "Regular place near 51.610, -0.220",
          address: {
            street: "Example Road",
            city: "Exampleton",
            postalCode: "ZZ1 1AA"
          },
          clusterKey: "51.610,-0.220",
          latitude: 51.61,
          longitude: -0.22,
          radiusMeters: 160,
          startedAt: "2026-07-06T09:00:00.000Z",
          stoppedAt: "2026-07-06T09:24:00.000Z",
          sampleCount: 3
        }
      },
      session
    );

    expect(result.candidate).toMatchObject({ action: "record_only", reviewStatus: "confirmed", confidence: "hint" });
    const learnedPlaceInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into learned_places")
    );
    expect(learnedPlaceInsert).toBeUndefined();
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into review_items"))).toBe(false);
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into time_entries"))).toBe(false);
  });

  it("keeps a single long learned stay as one-off review evidence without a place upsert", async () => {
    const client = {
      query: vi.fn(async (statement: string) => (
        statement.includes("insert into activity_events")
          ? { rows: [{ id: "event-one-off" }] }
          : { rows: [] }
      )),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent({
      source: "location_learning",
      type: "learned_place_visit",
      occurredAt: new Date("2026-07-06T10:15:00.000Z"),
      rawPayload: {
        candidateName: "Near Synthetic Lane",
        clusterKey: "10.740,20.456",
        latitude: 10.739532,
        longitude: 20.45631,
        startedAt: "2026-07-06T09:00:00.000Z",
        stoppedAt: "2026-07-06T10:15:00.000Z",
        durationSeconds: 4500,
        sampleCount: 5,
        currentVisitSampleCount: 5,
        visitCount: 1,
        distinctDayCount: 1,
        averageAccuracyMeters: 30,
        maxClusterSpreadMeters: 35
      }
    }, session);

    expect(result.candidate).toMatchObject({
      action: "create_review_item",
      reviewStatus: "needs_review",
      confidence: "low"
    });
    expect(result.candidate.reason).toContain("not a saved-place suggestion");
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into review_items"))).toBe(true);
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into learned_places"))).toBe(false);
  });

  it("upserts a repeated stable cluster as a saveable learned-place candidate", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        return (
        statement.includes("insert into activity_events")
          ? { rows: [{ id: "event-learned" }] }
          : { rows: [] }
        );
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent({
      source: "location_learning",
      type: "learned_place_visit",
      occurredAt: new Date("2026-07-07T09:25:00.000Z"),
      rawPayload: {
        address: {
          name: "Example Grocer",
          street: "Example Road",
          city: "Exampleton",
          postalCode: "ZZ1 1AA",
          formattedAddress: "Example Road, Exampleton, ZZ1 1AA"
        },
        clusterKey: "51.610,-0.220",
        latitude: 51.61,
        longitude: -0.22,
        radiusMeters: 160,
        clusterFirstSeenAt: "2026-07-06T09:00:00.000Z",
        startedAt: "2026-07-07T09:00:00.000Z",
        stoppedAt: "2026-07-07T09:25:00.000Z",
        sampleCount: 6,
        currentVisitSampleCount: 3,
        visitCount: 2,
        distinctDayCount: 2,
        totalDwellMs: 49 * 60_000,
        longestDwellMs: 25 * 60_000,
        averageAccuracyMeters: 35,
        maxClusterSpreadMeters: 40
      }
    }, session);

    expect(result.candidate).toMatchObject({
      action: "create_review_item",
      reviewStatus: "needs_review",
      confidence: "medium",
      title: "Example Grocer"
    });
    const learnedPlaceInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into learned_places")
    );
    expect(learnedPlaceInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      null,
      "51.610,-0.220",
      "Example Grocer",
      51.61,
      -0.22,
      160,
      2,
      2,
      6,
      2940,
      1500,
      35,
      40,
      "2026-07-06T09:00:00.000Z",
      "2026-07-07T09:25:00.000Z",
      "medium",
      expect.any(String),
      "Example Grocer",
      "Example Road, Exampleton, ZZ1 1AA",
      expect.any(String)
    ]);
  });

  it("suppresses learned-place prompts for ignored clusters", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("from learned_places")) return { rows: [{ id: "learned-ignored" }] };
        if (statement.includes("insert into activity_events")) return { rows: [{ id: "event-learned" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent(
      {
        source: "location_learning",
        type: "learned_place_visit",
        occurredAt: new Date("2026-07-06T09:24:00.000Z"),
        rawPayload: {
          clusterKey: "51.610,-0.220",
          latitude: 51.61,
          longitude: -0.22,
          startedAt: "2026-07-06T09:00:00.000Z",
          stoppedAt: "2026-07-06T09:24:00.000Z"
        }
      },
      session
    );

    expect(result.candidate).toMatchObject({
      action: "record_only",
      reviewStatus: "ignored"
    });
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into learned_places"))).toBe(false);
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into review_items"))).toBe(false);
  });

  it("rolls back when a replacement start would stop the active timer before it began", async () => {
    const occurredAt = new Date("2026-07-05T09:30:00.000Z");
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("as available")) return { rows: [{ available: true }] };
        if (statement.includes("for update")) {
          return { rows: [{ id: "active-1", startedAt: "2026-07-05T09:45:00.000Z" }] };
        }
        return statement.includes("returning id") ? { rows: [{ id: "event-1" }] } : { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(processActivityEvent(
      {
        source: "manual_app",
        type: "timer_start",
        occurredAt,
        categoryId: categoryId()
      },
      session
    )).rejects.toThrow(/Start time must be after/);

    expect(client.query).toHaveBeenCalledWith("rollback");
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("set stopped_at = $1"))).toBe(false);
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into time_entries"))).toBe(false);
    expect(client.release).toHaveBeenCalled();
  });
});

describe("place persistence", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("creates category-first places without default project or auto-start", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ available: true }] });
    mocks.query.mockResolvedValueOnce({
      rows: [{
        id: placeId(),
        name: "Gym",
        latitude: 51.5,
        longitude: -0.12,
        radiusMeters: 100,
        priority: 5,
        defaultProjectId: null,
        defaultCategoryId: categoryId(),
        defaultActivityDescription: "Workout",
        autoStart: false
      }]
    });

    const result = await createPlace(
      {
        name: " Gym ",
        latitude: 51.5,
        longitude: -0.12,
        radiusMeters: 100,
        priority: 5,
        defaultCategoryId: categoryId(),
        defaultActivityDescription: " Workout ",
        autoStart: false
      },
      session
    );

    expect(result?.name).toBe("Gym");
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("default_project_id"),
      [
        session.workspaceId,
        "Gym",
        51.5,
        -0.12,
        100,
        5,
        categoryId(),
        "Workout",
        false,
        true,
        // Automatic logging is on for newly saved places.
        true,
        null
      ]
    );
  });

  it("promotes a learned candidate while creating a saved place", async () => {
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("from learned_places")) return { rows: [{ id: "learned-1" }] };
        if (statement.includes("with inserted as")) {
          return {
            rows: [{
              id: placeId(),
              name: "Office",
              latitude: 51.5,
              longitude: -0.12,
              radiusMeters: 160,
              priority: 5,
              defaultProjectId: null,
              defaultProjectName: null,
              defaultCategoryId: null,
              defaultCategoryName: null,
              defaultActivityDescription: null,
              autoStart: false
            }]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await createPlaceFromLearnedPlace(
      "40000000-0000-4000-8000-000000000001",
      {
        name: "Office",
        latitude: 51.5,
        longitude: -0.12,
        radiusMeters: 160,
        priority: 5,
        autoStart: false
      },
      session
    );

    expect(result?.id).toBe(placeId());
    expect(client.query).toHaveBeenCalledWith("begin");
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("from learned_places"),
      ["40000000-0000-4000-8000-000000000001", session.workspaceId, session.userId]
    );
    expect(String(client.query.mock.calls.find(([statement]) => String(statement).includes("from learned_places"))?.[0]))
      .toContain("classification = 'place_candidate'");
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("set status = 'accepted'"),
      ["40000000-0000-4000-8000-000000000001", session.workspaceId, session.userId, placeId()]
    );
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it("caches a lazy geocode only for a scoped saveable candidate", async () => {
    const address = {
      name: "Example Gym Exampleton",
      street: "Sample Street",
      city: "Exampleton",
      postalCode: "ZZ2 2BB",
      formattedAddress: "Sample Street, Exampleton, ZZ2 2BB"
    };
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("select latitude, longitude")) {
          return { rows: [{ latitude: 10.735, longitude: 20.47 }] };
        }
        if (statement.includes("update learned_places")) {
          return {
            rows: [{
              id: "40000000-0000-4000-8000-000000000001",
              name: "Example Gym Exampleton",
              address,
              poiName: "Example Gym Exampleton",
              formattedAddress: address.formattedAddress,
              geocodedAt: "2026-07-14T10:00:00.000Z"
            }]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await resolveLearnedPlaceLocation(
      "40000000-0000-4000-8000-000000000001",
      address,
      session
    );

    expect(result).toMatchObject({ name: "Example Gym Exampleton", formattedAddress: address.formattedAddress });
    const scopedSelect = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("select latitude, longitude")
    );
    expect(scopedSelect?.[0]).toContain("classification = 'place_candidate'");
    expect(scopedSelect?.[1]).toEqual([
      "40000000-0000-4000-8000-000000000001",
      session.workspaceId,
      session.userId
    ]);
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it("ignores learned candidates without touching saved places", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ id: "40000000-0000-4000-8000-000000000001" }] });

    const result = await updateLearnedPlaceStatus(
      "40000000-0000-4000-8000-000000000001",
      "ignored",
      session
    );

    expect(result?.id).toBe("40000000-0000-4000-8000-000000000001");
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("set status = $4"),
      ["40000000-0000-4000-8000-000000000001", session.workspaceId, session.userId, "ignored"]
    );
  });

  it("forgets learned candidates without touching saved places", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ id: "40000000-0000-4000-8000-000000000001" }] });

    const result = await deleteLearnedPlace(
      "40000000-0000-4000-8000-000000000001",
      session
    );

    expect(result?.id).toBe("40000000-0000-4000-8000-000000000001");
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("delete from learned_places"),
      ["40000000-0000-4000-8000-000000000001", session.workspaceId, session.userId]
    );
  });

  it("updates only the supplied mobile place fields", async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [{ id: placeId(), name: "Office", radiusMeters: 150, defaultActivityDescription: null }]
    });

    await updatePlace(
      placeId(),
      {
        name: "Office",
        radiusMeters: 150,
        defaultCategoryId: null,
        defaultActivityDescription: null
      },
      session
    );

    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("where id = $1 and workspace_id = $2"),
      [
        placeId(),
        session.workspaceId,
        true,
        "Office",
        false,
        null,
        false,
        null,
        true,
        150,
        false,
        5,
        true,
        null,
        true,
        null,
        false,
        false,
        false,
        true,
        // An older app sends neither Log automatically nor explicit visit consent.
        false,
        false,
        false,
        false
      ]
    );
  });

  it("treats a place field present as undefined as not sent, so it is never written as null", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ id: placeId(), name: "Office" }] });

    await updatePlace(
      placeId(),
      { name: "Office", defaultCategoryId: undefined, defaultActivityDescription: undefined, radiusMeters: undefined, autoLog: undefined },
      session
    );

    const values = mocks.query.mock.calls[0]?.[1] as unknown[];
    // $9 radius, $13 default category, $15 default activity description, $21 auto-log: all "not sent".
    expect([values[8], values[12], values[14], values[20]]).toEqual([false, false, false, false]);
  });

  const deleteClient =(overrides: (statement: string) => unknown = () => undefined) => ({
    query: vi.fn<(statement: string, values?: unknown[]) => Promise<{ rows: unknown[] }>>(async (statement) => {
      const override = overrides(statement);
      if (override instanceof Error) throw override;
      if (override) return override as { rows: unknown[] };
      if (statement.startsWith("select id from places") || statement.startsWith("delete from places")) return { rows: [{ id: placeId() }] };
      if (statement.includes("from workspace_members")) return { rows: [{ userId: "b-user" }, { userId: "a-user" }].sort((x, y) => x.userId.localeCompare(y.userId)) };
      return { rows: [] };
    }),
    release: vi.fn()
  });
  const flat = (statement: unknown) => String(statement).replace(/\s+/g, " ").trim();

  it("deletes a place under every owner's location lock, clearing both journey ends first, in one transaction", async () => {
    const client = deleteClient();
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(deletePlace(placeId(), session)).resolves.toEqual({ id: placeId() });

    const calls = client.query.mock.calls.map(([statement, values]) => [flat(statement), values] as const);
    expect(calls.map(([statement]) => statement.slice(0, 40))).toEqual([
      "begin",
      "set local lock_timeout = '10000ms'",
      "select id from places where id = $1 and ",
      "select user_id::text as \"userId\" from wo",
      "select pg_advisory_xact_lock(hashtext($1",
      "select pg_advisory_xact_lock(hashtext($1",
      "update commute_segments set from_place_i",
      "delete from places where id = $1 and wor",
      "commit"
    ]);
    // The location writers' owner lock, in user-id order, before any row is touched (Codex r1 on #449).
    expect(calls[4][1]).toEqual([session.workspaceId, "a-user"]);
    expect(calls[5][1]).toEqual([session.workspaceId, "b-user"]);
    // Both ends in one statement: SET NULL clears one column per update and the commute owner
    // trigger rejects a round trip whose other end still names the deleted place.
    expect(calls[6][0]).toContain("set from_place_id = case when from_place_id = $1 then null else from_place_id end, to_place_id = case when to_place_id = $1 then null else to_place_id end");
    expect(calls[6][1]).toEqual([placeId(), session.workspaceId]);
    expect(calls[7][1]).toEqual([placeId(), session.workspaceId]);
    expect(client.release).toHaveBeenCalled();
  });

  it("returns null without locking or touching journeys when the place is not in the workspace", async () => {
    const client = deleteClient((statement) => statement.startsWith("select id from places") ? { rows: [] } : undefined);
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(deletePlace(placeId(), session)).resolves.toBeNull();

    expect(client.query.mock.calls.map(([statement]) => flat(statement))).toEqual([
      "begin", "set local lock_timeout = '10000ms'", "select id from places where id = $1 and workspace_id = $2", "rollback"
    ]);
  });

  it("turns a database refusal into PlaceDeleteBlockedError and rolls back", async () => {
    const refusal = Object.assign(new Error("Commute origin place must belong to its workspace"), { code: "P0001" });
    const client = deleteClient((statement) => statement.startsWith("delete from places") ? refusal : undefined);
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(deletePlace(placeId(), session)).rejects.toBeInstanceOf(PlaceDeleteBlockedError);
    expect(client.query).toHaveBeenLastCalledWith("rollback");
    expect(client.release).toHaveBeenCalled();
  });

  it("answers busy when location sync holds the lock past the timeout", async () => {
    const timeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    const client = deleteClient((statement) => statement.startsWith("select pg_advisory_xact_lock") ? timeout : undefined);
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(deletePlace(placeId(), session, { lockTimeoutMs: 250 })).rejects.toBeInstanceOf(PlaceDeleteBusyError);
    expect(client.query).toHaveBeenCalledWith("set local lock_timeout = '250ms'");
    expect(client.query).toHaveBeenLastCalledWith("rollback");
  });

  it("retries a transaction Postgres aborted as a deadlock, at most three times", async () => {
    const deadlock = () => Object.assign(new Error("deadlock detected"), { code: "40P01" });
    const aborted = () => deleteClient((statement) => statement.startsWith("update commute_segments") ? deadlock() : undefined);
    const first = aborted();
    const second = deleteClient();
    mocks.pool.connect.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    await expect(deletePlace(placeId(), session)).resolves.toEqual({ id: placeId() });
    expect(first.query).toHaveBeenLastCalledWith("rollback");
    expect(first.release).toHaveBeenCalled();
    expect(second.query).toHaveBeenLastCalledWith("commit");

    const stuck = [aborted(), aborted(), aborted()];
    for (const client of stuck) mocks.pool.connect.mockResolvedValueOnce(client);
    await expect(deletePlace(placeId(), session)).rejects.toMatchObject({ code: "40P01" });
    expect(stuck.every((client) => client.release.mock.calls.length === 1)).toBe(true);
  });

  it("keeps a lost connection a server error", async () => {
    const lost = Object.assign(new Error("Connection terminated"), { code: "57P01" });
    const client = deleteClient((statement) => statement.startsWith("select id from places") ? lost : undefined);
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(deletePlace(placeId(), session)).rejects.toBe(lost);
  });
});

describe("automation rule creation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("no longer creates automation rules through the entity endpoint", async () => {
    await expect(
      createEntity("automation_rule", { name: "Station pickup", placeId: placeId() }, session)
    ).rejects.toMatchObject({ code: "unsupported_entity", status: 400, message: "Unsupported entity: automation_rule" });
    expect(mocks.query).not.toHaveBeenCalled();
  });
});

describe("health event persistence", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getNormalizationContext.mockResolvedValue({
      projects: [],
      categories: [
        { id: healthCategoryId(), name: "Health", color: "moss", isPinned: false },
        { id: sleepCategoryId(), name: "Sleep", color: "lime", isPinned: false }
      ],
      places: [],
      automationRules: []
    });
  });

  it("stores health sleep imports with HealthKit payload fields and idempotent conflict handling", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        return statement.includes("returning id") ? { rows: [{ id: "event-1" }] } : { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(healthSleepEvent(), session);

    const healthInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into health_sleep_segments")
    );
    expect(String(healthInsert?.[0])).toContain("where external_sample_id is not null");
    expect(healthInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      "sleep-core-1",
      "healthkit",
      "Apple Watch",
      "asleep_core",
      "2026-06-06T23:55:00.000Z",
      "2026-06-07T02:15:00.000Z",
      JSON.stringify((healthSleepEvent().rawPayload.samples as Array<Record<string, unknown>>)[0])
    ]);
    expect(
      client.query.mock.calls.filter(([statement]) => String(statement).includes("insert into health_sleep_segments"))
    ).toHaveLength(3);
    const reviewInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into review_items")
    );
    expect(String(reviewInsert?.[0])).toContain("suggested_stopped_at");
    expect(reviewInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      "event-1",
      "health_sleep_import_suggestion",
      "Sleep",
      null,
      sleepCategoryId(),
      null,
      "2026-06-06T23:55:00.000Z",
      "2026-06-07T06:27:00.000Z",
      "high",
      "Sleep imports are reviewed when the duration or confidence is uncertain.",
      null
    ]);
    expect(client.query).toHaveBeenCalledWith("commit");
    expect(client.release).toHaveBeenCalled();
  });

  it("auto-confirms high-confidence Health sleep as completed Sleep time", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("from time_entries")) return { rows: [] };
        return statement.includes("returning id") ? { rows: [{ id: "event-1" }] } : { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(
      healthSleepEvent({ autoConfirm: true, durationSeconds: 23520 }),
      session
    );

    const entryInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into time_entries")
    );
    expect(entryInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      null,
      sleepCategoryId(),
      null,
      "health_sleep",
      "high",
      "Sleep",
      "2026-06-06T23:55:00.000Z",
      "2026-06-07T06:27:00.000Z",
      "event-1"
    ]);
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into review_items"))
    ).toBeUndefined();
    expect(
      client.query.mock.calls.filter(([statement]) => String(statement).includes("insert into health_sleep_segments"))
    ).toHaveLength(3);
  });

  it("updates an incomplete Health sleep entry when the same-source session is extended", async () => {
    const client = healthSleepReconciliationClient({
      existingStartedAt: "2026-07-31T21:53:00.000Z",
      existingStoppedAt: "2026-08-01T03:24:00.000Z"
    });
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent(
      healthSleepEvent({
        autoConfirm: true,
        externalSampleId: "sleep-session-extended",
        startedAt: "2026-07-31T21:53:00.000Z",
        stoppedAt: "2026-08-01T04:51:00.000Z"
      }),
      session
    );

    expect(result).toMatchObject({
      eventId: "event-update",
      timeEntryId: "entry-sleep-existing",
      updatedExistingTimeEntry: true
    });
    const update = client.query.mock.calls.find(([statement]) =>
      String(statement).startsWith("update time_entries")
    );
    expect(update?.[1]).toEqual([
      "entry-sleep-existing",
      session.workspaceId,
      session.userId,
      "2026-07-31T21:53:00.000Z",
      "2026-08-01T04:51:00.000Z"
    ]);
    expect(client.query.mock.calls.some(([statement]) =>
      String(statement).includes("insert into time_entries")
    )).toBe(false);
    expect(client.query.mock.calls.some(([statement]) =>
      String(statement).includes("insert into review_items")
    )).toBe(false);
    const statements = client.query.mock.calls.map(([statement]) => String(statement));
    const lockIndex = statements.findIndex((statement) => statement.includes("pg_advisory_xact_lock"));
    const matchIndex = statements.findIndex((statement) => statement.includes("matching_health_sleep_session"));
    const eventIndex = statements.findIndex((statement) => statement.includes("insert into activity_events"));
    const updateIndex = statements.findIndex((statement) => statement.startsWith("update time_entries"));
    expect(lockIndex).toBeGreaterThan(-1);
    expect(lockIndex).toBeLessThan(matchIndex);
    expect(eventIndex).toBeGreaterThan(matchIndex);
    expect(eventIndex).toBeGreaterThan(lockIndex);
    expect(updateIndex).toBeGreaterThan(eventIndex);
  });

  it("does not shrink a complete Health sleep entry when an incomplete version arrives later", async () => {
    const client = healthSleepReconciliationClient({
      existingStartedAt: "2026-07-31T21:53:00.000Z",
      existingStoppedAt: "2026-08-01T04:51:00.000Z"
    });
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(
      healthSleepEvent({
        autoConfirm: true,
        externalSampleId: "sleep-session-incomplete",
        startedAt: "2026-07-31T21:53:00.000Z",
        stoppedAt: "2026-08-01T03:24:00.000Z"
      }),
      session
    );

    const update = client.query.mock.calls.find(([statement]) =>
      String(statement).startsWith("update time_entries")
    );
    expect(update?.[1]).toEqual(expect.arrayContaining([
      "2026-07-31T21:53:00.000Z",
      "2026-08-01T04:51:00.000Z"
    ]));
    expect(client.query.mock.calls.some(([statement]) =>
      String(statement).includes("insert into time_entries")
    )).toBe(false);
  });

  it("auto-logs Sleep alongside a manually created Sleep entry without changing it", async () => {
    const client = healthSleepAmbiguityClient({ source: "manual_app" });
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(
      healthSleepEvent({ autoConfirm: true, externalSampleId: "manual-conflict" }),
      session
    );

    expect(client.query.mock.calls.some(([statement]) =>
      String(statement).includes("insert into review_items")
    )).toBe(false);
    expect(client.query.mock.calls.some(([statement]) =>
      String(statement).includes("insert into time_entries")
    )).toBe(true);
  });

  it("leaves a manually edited imported Sleep entry protected in Review", async () => {
    const client = healthSleepAmbiguityClient({ source: "health_sleep" });
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(
      healthSleepEvent({ autoConfirm: true, externalSampleId: "edited-conflict" }),
      session
    );

    const matchingLookup = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("matching_health_sleep_session")
    );
    expect(String(matchingLookup?.[0])).toContain("te.user_edited_at is null");
    expect(client.query.mock.calls.some(([statement]) =>
      String(statement).includes("insert into review_items")
    )).toBe(true);
  });

  it("protects legacy imported Sleep entries that have no event provenance", async () => {
    const client = healthSleepAmbiguityClient({ source: "health_sleep" });
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(
      healthSleepEvent({ autoConfirm: true, externalSampleId: "legacy-no-provenance" }),
      session
    );

    const collisionLookup = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("unsafe_health_sleep_collision")
    );
    expect(String(collisionLookup?.[0])).not.toContain("join activity_events");
    expect(client.query.mock.calls.some(([statement]) =>
      String(statement).includes("insert into review_items")
    )).toBe(true);
    expect(client.query.mock.calls.some(([statement]) =>
      String(statement).includes("insert into time_entries")
    )).toBe(false);
  });

  it("keeps cross-source and weak same-source overlaps ambiguous", async () => {
    for (const scenario of [
      {
        name: "cross-source",
        existingSourceName: "iPhone",
        incoming: healthSleepEvent({ autoConfirm: true, externalSampleId: "cross-source" })
      },
      {
        name: "weak-overlap",
        existingSourceName: "Apple Watch",
        incoming: healthSleepEvent({
          autoConfirm: true,
          externalSampleId: "weak-overlap",
          startedAt: "2026-06-07T05:27:00.000Z",
          stoppedAt: "2026-06-07T08:27:00.000Z"
        })
      }
    ]) {
      const client = healthSleepAmbiguityClient({
        source: "health_sleep",
        includeHealthMatchCandidate: true,
        existingSourceName: scenario.existingSourceName
      });
      mocks.pool.connect.mockResolvedValueOnce(client);

      await processActivityEvent(scenario.incoming, session);

      expect(
        client.query.mock.calls.some(([statement]) =>
          String(statement).includes("insert into review_items")
        ),
        scenario.name
      ).toBe(true);
      expect(client.query.mock.calls.some(([statement]) =>
        String(statement).startsWith("update time_entries")
      )).toBe(false);
    }
  });

  it("does not duplicate auto-confirmed Health sleep entries on clientEventId retry", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("client_event_id = $3")) return { rows: [{ eventId: "event-existing", processingDisposition: "confirmed", timeEntryId: null }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent(
      {
        ...healthSleepEvent({ autoConfirm: true, durationSeconds: 23520 }),
        clientEventId: "healthkit-sleep:sleep-session-1"
      },
      session
    );

    expect(result).toEqual({
      eventId: "event-existing",
      processingDisposition: "confirmed",
      candidate: expect.objectContaining({ action: "create_time_entry" }),
      duplicate: true
    });
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"))
    ).toBeUndefined();
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it("rounds fractional Health workout durations before inserting integer duration seconds", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        return statement.includes("returning id") ? { rows: [{ id: "event-1" }] } : { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(healthWorkoutEvent(), session);

    const healthInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into health_workouts")
    );
    expect(String(healthInsert?.[0])).toContain("duration_seconds");
    expect(healthInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      "workout-sample-1",
      "healthkit",
      "walking",
      "2026-06-07T06:39:00.000Z",
      "2026-06-07T07:43:18.000Z",
      3858,
      5123.75,
      284.5,
      JSON.stringify(healthWorkoutEvent().rawPayload)
    ]);
  });

  it("reuses the Health category for Health workout review suggestions", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        return statement.includes("returning id") ? { rows: [{ id: "event-1" }] } : { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(healthWorkoutEvent({ description: "Walk" }), session);

    const reviewInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into review_items")
    );
    expect(reviewInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      "event-1",
      "health_workout_import_suggestion",
      "Walk",
      null,
      healthCategoryId(),
      null,
      "2026-06-07T06:39:00.000Z",
      "2026-06-07T07:43:18.000Z",
      "high",
      "Health workouts are reviewed when the type, duration, or confidence is uncertain.",
      null
    ]);
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into categories"))
    ).toBeUndefined();
  });

  it("creates the Health category when a Health import has no matching category", async () => {
    mocks.getNormalizationContext.mockResolvedValueOnce({
      projects: [],
      categories: [],
      places: [],
      automationRules: []
    });
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("from categories")) return { rows: [] };
        if (statement.includes("insert into categories")) return { rows: [{ id: healthCategoryId() }] };
        return statement.includes("returning id") ? { rows: [{ id: "event-1" }] } : { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(healthWorkoutEvent({ description: "Walk" }), session);

    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("from categories"),
      [session.workspaceId, "Health"]
    );
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("insert into categories"),
      [session.workspaceId, "Health", "moss", "health", null, true]
    );
    const activityInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into activity_events")
    );
    expect((activityInsert?.[1] as unknown[])[10]).toBe(healthCategoryId());
  });

  it("auto-confirms high-confidence normal Health workouts as completed entries", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("from time_entries")) return { rows: [] };
        return statement.includes("returning id") ? { rows: [{ id: "event-1" }] } : { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(healthWorkoutEvent({ autoConfirm: true, description: "Walk" }), session);

    const entryInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into time_entries")
    );
    expect(entryInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      null,
      healthCategoryId(),
      null,
      "health_workout",
      "high",
      "Walk",
      "2026-06-07T06:39:00.000Z",
      "2026-06-07T07:43:18.000Z",
      "event-1"
    ]);
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into review_items"))
    ).toBeUndefined();
  });

  it("sends short or unknown Health workouts to review", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        return statement.includes("returning id") ? { rows: [{ id: "event-1" }] } : { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(healthWorkoutEvent({
      autoConfirm: true,
      description: "Walk",
      durationSeconds: 120,
      stoppedAt: "2026-06-07T06:41:00.000Z"
    }), session);

    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into review_items"))
    ).toBeTruthy();
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"))
    ).toBeUndefined();
  });

  it("auto-logs eligible Health workouts alongside existing tracked time", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("from time_entries")) return { rows: [{ id: "entry-existing" }] };
        return statement.includes("returning id") ? { rows: [{ id: "event-1" }] } : { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(healthWorkoutEvent({ autoConfirm: true, description: "Walk" }), session);

    const reviewInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into review_items")
    );
    expect(reviewInsert).toBeUndefined();
    expect(client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"))).toBeTruthy();

  });

  it("reprocesses existing high-confidence Walk review candidates using current preferences", async () => {
    const client = reprocessClient([
      healthWorkoutReviewRow({
        id: "review-walk-4",
        eventId: "event-walk-4",
        startedAt: "2026-07-06T06:33:00.000Z",
        stoppedAt: "2026-07-06T06:37:00.000Z",
        durationSeconds: 4 * 60
      }),
      healthWorkoutReviewRow({
        id: "review-walk-5",
        eventId: "event-walk-5",
        startedAt: "2026-07-04T18:19:00.000Z",
        stoppedAt: "2026-07-04T18:24:00.000Z",
        durationSeconds: 5 * 60
      }),
      healthWorkoutReviewRow({
        id: "review-walk-37",
        eventId: "event-walk-37",
        startedAt: "2026-07-04T19:09:00.000Z",
        stoppedAt: "2026-07-04T19:46:00.000Z",
        durationSeconds: 37 * 60,
        workoutType: null
      })
    ]);
    const original = client.query.getMockImplementation()!;
    client.query.mockImplementation(async (sql, values) => sql.includes("select count(*)::int")
      ? { rows: [{ count: 1 }] } : original(sql, values));
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    const reviewSelect = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("from review_items ri") && String(statement).includes("for update of ri")
    );
    expect(reviewSelect?.[0]).toContain("nowait");
    expect(result).toMatchObject({
      checkedCount: 3,
      confirmedCount: 2,
      remainingReviewCount: 1,
      updatedCategoryCount: 3
    });
    const entryInserts = client.query.mock.calls.filter(([statement]) =>
      String(statement).includes("insert into time_entries")
    );
    expect(entryInserts).toHaveLength(2);
    expect(entryInserts.map(([, values]) => (values as unknown[])[10])).toEqual([
      "event-walk-5",
      "event-walk-37"
    ]);
    expect(entryInserts.every(([, values]) => (values as unknown[])[3] === healthCategoryId())).toBe(true);
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("set suggested_category_id = $2"),
      ["review-walk-4", healthCategoryId()]
    );
    expect(
      client.query.mock.calls.filter(([statement]) =>
        String(statement).includes("set status = $2") &&
        ((statement as string).includes("update review_items"))
      ).map(([, values]) => (values as unknown[]).slice(0, 2))
    ).toEqual([
      ["review-walk-5", "accepted"],
      ["review-walk-37", "accepted"]
    ]);
  });

  it("reprocesses Health review candidates with custom auto-log mappings", async () => {
    const mappedCategoryId = "20000000-0000-4000-8000-000000000099";
    const client = reprocessClient([
      healthWorkoutReviewRow({
        id: "review-walk-mapped",
        eventId: "event-walk-mapped",
        durationSeconds: 37 * 60
      })
    ]);
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      },
      mappings: {
        walking: {
          categoryId: mappedCategoryId,
          description: "Morning walk"
        }
      }
    }, session);

    expect(result).toMatchObject({
      checkedCount: 1,
      confirmedCount: 1,
      updatedCategoryCount: 1
    });
    const entryInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into time_entries")
    );
    expect((entryInsert?.[1] as unknown[])[3]).toBe(mappedCategoryId);
    expect((entryInsert?.[1] as unknown[])[7]).toBe("Morning walk");
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("set suggested_category_id = $2"),
      ["review-walk-mapped", mappedCategoryId]
    );
  });

  it("selects at most 25 candidates without locks and commits each unit before the next", async () => {
    const rows = Array.from({length: 3}, (_, i) => healthWorkoutReviewRow({id:`review-walk-${i}`,eventId:`event-walk-${i}`}));
    const client = reprocessClient(rows);
    const original = client.query.getMockImplementation()!;
    client.query.mockImplementation(async (sql, values) => {
      if (sql.includes("select count(*)::int")) return {rows:[{count:5}]};
      return original(sql, values);
    });
    mocks.pool.connect.mockResolvedValue(client);
    const result = await reprocessHealthReviewItems({ limit: 2, preferences: {sleep:false} }, session);
    expect(result).toMatchObject({batchSize:2,checkedCount:2,confirmedCount:2,remaining:5,hasMore:true,nextCursor:"review-walk-1"});
    const calls=client.query.mock.calls;
    const reads=calls.filter(([sql])=>String(sql).includes("from review_items ri")&&!String(sql).includes("count(*)"));
    expect(reads[0][0]).not.toContain("for update");
    expect(reads[0][1]).toEqual([session.workspaceId,session.userId,null,3]);
    const locks=calls.map(([sql],i)=>String(sql).includes("for update of ri nowait")?i:-1).filter(i=>i>=0);
    expect(locks).toHaveLength(2);
    expect(calls.slice(locks[0],locks[1]).some(([sql])=>sql==="commit")).toBe(true);
  });

  it("ignores existing Walk review candidates when Walking import is disabled", async () => {
    const client = reprocessClient([
      healthWorkoutReviewRow({
        id: "review-walk-disabled",
        eventId: "event-walk-disabled",
        durationSeconds: 37 * 60
      })
    ]);
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: false,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result).toMatchObject({
      checkedCount: 1,
      confirmedCount: 0,
      ignoredCount: 1
    });
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"))
    ).toBeUndefined();
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("set status = $2"),
      ["review-walk-disabled", "ignored"]
    );
  });

  it.each([
    ["medium_high", "walking", true, 2220, 1],
    ["medium", "walking", true, 2220, 0],
    ["high", "swimming", true, 2220, 1],
    ["high", "swimming", false, 2220, 0],
    ["high", "walking", true, 60, 0],
    ["high", "unknown", false, 2220, 0]
  ] as const)("reprocesses %s %s with preference %s and duration %i", async (confidence, workoutType, enabled, seconds, expected) => {
    const client = reprocessClient([{ ...healthWorkoutReviewRow({ workoutType, durationSeconds: seconds, stoppedAt: new Date(Date.parse("2026-07-04T19:09:00.000Z") + seconds * 1000).toISOString() }), title: workoutType === "unknown" ? "Unknown workout" : "Workout", confidence }]);
    mocks.pool.connect.mockResolvedValue(client);
    const result = await reprocessHealthReviewItems({ preferences: { swimming: enabled } }, session);
    expect(result.confirmedCount).toBe(expected);
    expect(client.query.mock.calls.filter(([statement])=>String(statement).includes("insert into time_entries"))).toHaveLength(expected);
  });

  it("reprocesses overlapping Health despite a stale manual timer", async () => {
    const client = reprocessClient([
      healthWorkoutReviewRow({
        id: "review-overlap",
        eventId: "event-overlap",
        durationSeconds: 16 * 60
      })
    ]);
    client.query.mockImplementation(async (statement: string) => {
      if (statement.includes("from review_items ri") && !statement.includes("count(*)")) {
        return {
          rows: [
            healthWorkoutReviewRow({
              id: "review-overlap",
              eventId: "event-overlap",
              durationSeconds: 16 * 60
            })
          ]
        };
      }
      if (statement.includes("from categories")) return { rows: [{ id: healthCategoryId() }] };
      if (statement.includes("created_from_event_id = $3")) return { rows: [] };
      if (statement.includes("health_covering_entry")) return { rows: [] };
      if (statement.includes("from time_entries te")) {
        return {
          rows: [
            {
              id: "entry-open",
              description: "BAU",
              source: "manual_app",
              reviewStatus: "confirmed",
              startedAt: "2026-07-04T08:00:00.000Z",
              stoppedAt: null,
              categoryName: "Work",
              stoppedAtIsNull: true
            }
          ]
        };
      }
      return { rows: [] };
    });
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result).toMatchObject({ checkedCount: 1, confirmedCount: 1, leftInReviewCount: 0, reasons: [] });
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into time_entries"))).toBe(true);

  });

  it("does not mistake another overlapping Health workout for the same sample", async () => {
    const client = reprocessClient([
      healthWorkoutReviewRow({
        id: "review-walk-covered",
        eventId: "event-walk-covered",
        durationSeconds: 37 * 60
      })
    ]);
    client.query.mockImplementation(async (statement: string) => {
      if (statement.includes("from review_items ri") && !statement.includes("count(*)")) {
        return {
          rows: [
            healthWorkoutReviewRow({
              id: "review-walk-covered",
              eventId: "event-walk-covered",
              durationSeconds: 37 * 60
            })
          ]
        };
      }
      if (statement.includes("from categories")) return { rows: [{ id: healthCategoryId() }] };
      if (statement.includes("created_from_event_id = $3")) return { rows: [] };
      if (statement.includes("health_covering_entry")) {
        return {
          rows: [
            {
              id: "entry-covered",
              description: "Walk",
              source: "health_workout",
              reviewStatus: "confirmed",
              startedAt: "2026-07-04T19:09:00.000Z",
              stoppedAt: "2026-07-04T19:46:00.000Z",
              categoryName: "Health",
              stoppedAtIsNull: false
            }
          ]
        };
      }
      if (statement.includes("started_at < $4::timestamptz")) {
        throw new Error("Covered Health review items should not run generic overlap checks.");
      }
      return { rows: [] };
    });
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result).toMatchObject({
      checkedCount: 1,
      confirmedCount: 1,
      remainingReviewCount: 0
    });
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"))
    ).toBeTruthy();
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("set status = $2"),
      ["review-walk-covered", "accepted"]
    );
  });

  it("reprocesses existing eligible Sleep review candidates into confirmed Sleep entries", async () => {
    const client = reprocessClient([
      healthSleepReviewRow({
        id: "review-sleep",
        eventId: "event-sleep",
        startedAt: "2026-07-06T23:55:00.000Z",
        stoppedAt: "2026-07-07T06:27:00.000Z",
        durationSeconds: 23520
      })
    ]);
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result.confirmedCount).toBe(1);
    const entryInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into time_entries")
    );
    expect(entryInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      null,
      sleepCategoryId(),
      null,
      "health_sleep",
      "high",
      "Sleep",
      "2026-07-06T23:55:00.000Z",
      "2026-07-07T06:27:00.000Z",
      "event-sleep"
    ]);
  });

  it("repairs old confirmed Health-category Sleep entries when Sleep import is enabled", async () => {
    const client = reprocessClient([]);
    client.query.mockImplementation(async (statement: string) => {
      if (statement.includes("from review_items ri") && !statement.includes("count(*)")) return { rows: [] };
      if (statement.includes("from categories")) return { rows: [{ id: sleepCategoryId() }] };
      if (statement.includes("update time_entries te")) return { rowCount: 1, rows: [{ id: "entry-sleep-old" }] };
      if (statement.includes("select count(*)::int")) return { rows: [{ count: 0, unexplainedCount: 0 }] };
      return { rows: [] };
    });
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result).toMatchObject({
      checkedCount: 0,
      repairedSleepEntryCount: 1,
      remainingReviewCount: 0
    });
    const repairCall = client.query.mock.calls.find(([statement]) => String(statement).includes("update time_entries te"));
    expect(repairCall?.[0]).toContain("lower(current_category.name) = 'health'");
    expect(repairCall?.[0]).toContain("te.review_status in ('confirmed', 'accepted')");
    expect(repairCall?.[0]).toContain("lower(coalesce(te.description, '')) = 'sleep'");
    expect(repairCall?.[0]).toContain("te.source = 'health_sleep'");
    expect(repairCall?.[0]).toContain("ae.event_type = 'health_sleep_import'");
    expect(repairCall?.[1]).toEqual([session.workspaceId, session.userId, sleepCategoryId()]);
  });

  it("does not run the legacy Sleep category repair when Sleep import is disabled", async () => {
    const client = reprocessClient([]);
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: false,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result).toMatchObject({
      checkedCount: 0,
      repairedSleepEntryCount: 0
    });
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("update time_entries te"))
    ).toBeUndefined();
  });

  it("keeps a failed Health review candidate open while processing valid candidates", async () => {
    const client = reprocessClient([
      healthWorkoutReviewRow({
        id: "review-bad",
        eventId: "event-bad",
        durationSeconds: 37 * 60
      }),
      healthWorkoutReviewRow({
        id: "review-good",
        eventId: "event-good",
        durationSeconds: 37 * 60
      })
    ]);
    const original = client.query.getMockImplementation()!;
    client.query.mockImplementation(async (statement: string, values?: unknown[]) => {
      if (statement.includes("insert into time_entries") && values?.[10] === "event-bad") throw new Error("bad candidate");
      if (statement.includes("select count(*)::int")) return { rows: [{ count: 1 }] };
      return original(statement, values);
    });
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result).toMatchObject({
      checkedCount: 2,
      confirmedCount: 1,
      failedCount: 1,
      skippedCount: 1,
      remainingReviewCount: 1
    });
    expect(result.errorSummary[0]).toContain("review-bad");
    const entryInserts = client.query.mock.calls.filter(([statement]) =>
      String(statement).includes("insert into time_entries")
    );
    expect(entryInserts.map(([, values]) => (values as unknown[])[10])).toEqual([
      "event-bad",
      "event-good"
    ]);
    expect(client.query).toHaveBeenCalledWith("rollback to savepoint reprocess_health_item");
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it("consolidates legacy sleep stage review rows into one confirmed sleep entry", async () => {
    const client = reprocessClient([
      healthSleepReviewRow({
        id: "review-core",
        eventId: "event-core",
        startedAt: "2026-07-06T23:55:00.000Z",
        stoppedAt: "2026-07-07T02:15:00.000Z",
        durationSeconds: 140 * 60,
        suggestedCategoryId: healthCategoryId(),
        eventCategoryId: healthCategoryId()
      }),
      healthSleepReviewRow({
        id: "review-deep",
        eventId: "event-deep",
        startedAt: "2026-07-07T02:15:00.000Z",
        stoppedAt: "2026-07-07T03:10:00.000Z",
        durationSeconds: 55 * 60,
        suggestedCategoryId: healthCategoryId(),
        eventCategoryId: healthCategoryId()
      }),
      healthSleepReviewRow({
        id: "review-rem",
        eventId: "event-rem",
        startedAt: "2026-07-07T03:10:00.000Z",
        stoppedAt: "2026-07-07T06:27:00.000Z",
        durationSeconds: 197 * 60,
        suggestedCategoryId: healthCategoryId(),
        eventCategoryId: healthCategoryId()
      })
    ]);
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result).toMatchObject({
      checkedCount: 3,
      confirmedCount: 1,
      remainingReviewCount: 0
    });
    const entryInserts = client.query.mock.calls.filter(([statement]) =>
      String(statement).includes("insert into time_entries")
    );
    expect(entryInserts).toHaveLength(1);
    expect(entryInserts[0]?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      null,
      sleepCategoryId(),
      null,
      "health_sleep",
      "high",
      "Sleep",
      "2026-07-06T23:55:00.000Z",
      "2026-07-07T06:27:00.000Z",
      "event-core"
    ]);
    const acceptedUpdates = client.query.mock.calls.filter(([statement, values]) =>
      String(statement).includes("update review_items") &&
      String(statement).includes("set status = $2") &&
      (values as unknown[])?.[1] === "accepted"
    );
    expect(acceptedUpdates).toHaveLength(3);
    const coveringLookup = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("health_covering_entry")
    );
    expect(String(coveringLookup?.[0])).toContain("te.review_status in ('confirmed', 'accepted')");
  });

  it("accepts legacy sleep stage rows already covered by a confirmed Sleep entry", async () => {
    const rows = [
      healthSleepReviewRow({
        id: "review-core-covered",
        eventId: "event-core-covered",
        startedAt: "2026-07-06T23:55:00.000Z",
        stoppedAt: "2026-07-07T02:15:00.000Z",
        durationSeconds: 140 * 60,
        suggestedCategoryId: healthCategoryId(),
        eventCategoryId: healthCategoryId()
      }),
      healthSleepReviewRow({
        id: "review-deep-covered",
        eventId: "event-deep-covered",
        startedAt: "2026-07-07T02:15:00.000Z",
        stoppedAt: "2026-07-07T03:10:00.000Z",
        durationSeconds: 55 * 60,
        suggestedCategoryId: healthCategoryId(),
        eventCategoryId: healthCategoryId()
      }),
      healthSleepReviewRow({
        id: "review-rem-covered",
        eventId: "event-rem-covered",
        startedAt: "2026-07-07T03:10:00.000Z",
        stoppedAt: "2026-07-07T06:27:00.000Z",
        durationSeconds: 197 * 60,
        suggestedCategoryId: healthCategoryId(),
        eventCategoryId: healthCategoryId()
      })
    ];
    const client = reprocessClient(rows);
    client.query.mockImplementation(async (statement: string) => {
      if (statement.includes("from review_items ri") && !statement.includes("count(*)")) {
        return { rows };
      }
      if (statement.includes("from categories")) return { rows: [{ id: healthCategoryId() }] };
      if (statement.includes("created_from_event_id = $3")) return { rows: [] };
      if (statement.includes("health_covering_entry")) {
        return {
          rows: [
            {
              id: "entry-sleep-covered",
              description: "Sleep",
              source: "health_sleep",
              reviewStatus: "confirmed",
              startedAt: "2026-07-06T23:55:00.000Z",
              stoppedAt: "2026-07-07T06:27:00.000Z",
              categoryName: "Health",
              stoppedAtIsNull: false
            }
          ]
        };
      }
      if (statement.includes("started_at < $4::timestamptz")) {
        throw new Error("Covered sleep stages should not run generic overlap checks.");
      }
      return { rows: [] };
    });
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result).toMatchObject({
      checkedCount: 3,
      confirmedCount: 1,
      remainingReviewCount: 0
    });
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"))
    ).toBeUndefined();
    const acceptedUpdates = client.query.mock.calls.filter(([statement, values]) =>
      String(statement).includes("update review_items") &&
      String(statement).includes("set status = $2") &&
      (values as unknown[])?.[1] === "accepted"
    );
    expect(acceptedUpdates).toHaveLength(3);
  });

  it("ignores legacy awake sleep stage review rows during consolidation", async () => {
    const awakeRow = {
      ...healthSleepReviewRow({
        id: "review-awake",
        eventId: "event-awake",
        startedAt: "2026-07-07T04:39:00.000Z",
        stoppedAt: "2026-07-07T04:41:00.000Z",
        durationSeconds: 2 * 60,
        suggestedCategoryId: healthCategoryId(),
        eventCategoryId: healthCategoryId()
      }),
      title: "Sleep awake",
      rawPayload: {
        provider: "healthkit",
        externalSampleId: "event-awake",
        sleepStage: "awake",
        startedAt: "2026-07-07T04:39:00.000Z",
        stoppedAt: "2026-07-07T04:41:00.000Z",
        durationSeconds: 2 * 60
      }
    };
    const client = reprocessClient([awakeRow]);
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result).toMatchObject({
      checkedCount: 1,
      confirmedCount: 0,
      ignoredCount: 1,
      remainingReviewCount: 0
    });
    const ignoredUpdates = client.query.mock.calls.filter(([statement, values]) =>
      String(statement).includes("update review_items") &&
      String(statement).includes("set status = $2") &&
      (values as unknown[])?.[1] === "ignored"
    );
    expect(ignoredUpdates).toHaveLength(1);
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"))
    ).toBeUndefined();
  });

  it("accepts legacy sleep stage rows covered by a Health category Sleep entry", async () => {
    const row = {
      ...healthSleepReviewRow({
        id: "review-core-covered-by-manual-sleep",
        eventId: "event-core-covered-by-manual-sleep",
        startedAt: "2026-07-07T04:41:00.000Z",
        stoppedAt: "2026-07-07T04:46:00.000Z",
        durationSeconds: 5 * 60,
        suggestedCategoryId: healthCategoryId(),
        eventCategoryId: healthCategoryId()
      }),
      title: "Sleep asleep core",
      rawPayload: {
        provider: "healthkit",
        externalSampleId: "event-core-covered-by-manual-sleep",
        sleepStage: "asleep_core",
        startedAt: "2026-07-07T04:41:00.000Z",
        stoppedAt: "2026-07-07T04:46:00.000Z",
        durationSeconds: 5 * 60
      }
    };
    const client = reprocessClient([row]);
    client.query.mockImplementation(async (statement: string) => {
      if (statement.includes("from review_items ri") && !statement.includes("count(*)")) {
        return { rows: [row] };
      }
      if (statement.includes("from categories")) return { rows: [{ id: healthCategoryId() }] };
      if (statement.includes("created_from_event_id = $3")) return { rows: [] };
      if (statement.includes("health_covering_entry")) {
        return {
          rows: [
            {
              id: "entry-sleep-covered",
              description: "Sleep",
              source: "manual_app",
              reviewStatus: "confirmed",
              startedAt: "2026-07-07T00:00:00.000Z",
              stoppedAt: "2026-07-07T07:00:00.000Z",
              categoryName: "Health",
              stoppedAtIsNull: false
            }
          ]
        };
      }
      if (statement.includes("started_at < $4::timestamptz")) {
        throw new Error("Covered sleep stage should not run generic overlap checks.");
      }
      return { rows: [] };
    });
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result).toMatchObject({
      checkedCount: 1,
      confirmedCount: 1,
      remainingReviewCount: 0
    });
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"))
    ).toBeUndefined();
    const coveringLookup = client.query.mock.calls.find(([statement, values]) =>
      String(statement).includes("health_covering_entry") && (values as unknown[])?.[4] === "Sleep"
    );
    expect(coveringLookup).toBeTruthy();
    expect(String(coveringLookup?.[0])).toContain("te.review_status in ('confirmed', 'accepted')");
  });

  it("returns a structured failure when the Health category cannot be ensured", async () => {
    const client = reprocessClient([
      healthWorkoutReviewRow({
        id: "review-walk",
        eventId: "event-walk",
        durationSeconds: 37 * 60
      })
    ]);
    client.query.mockImplementation(async (statement: string, values?: unknown[]) => {
      if (statement.includes("from review_items ri") && !statement.includes("count(*)")) {
        return { rows: [healthWorkoutReviewRow({ id: "review-walk", eventId: "event-walk" })] };
      }
      if (statement.includes("from categories") && values?.[1] === "Sleep") return { rows: [{ id: sleepCategoryId() }] };
      if (statement.includes("update time_entries te")) return { rowCount: 0, rows: [] };
      if (statement.includes("from categories")) throw new Error("categories unavailable");
      return { rows: [] };
    });
    mocks.pool.connect.mockResolvedValue(client);

    const result = await reprocessHealthReviewItems({
      preferences: {
        sleep: true,
        walking: true,
        running: true,
        cycling: true,
        strength_training: false,
        swimming: false,
        other: false
      }
    }, session);

    expect(result).toMatchObject({
      checkedCount: 0,
      confirmedCount: 0,
      failedCount: 1
    });
    expect(result.errorSummary).toContain("health_unit_failed");
    expect(client.query).toHaveBeenCalledWith("rollback");
    expect(client.query).toHaveBeenCalledWith("commit");
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"))
    ).toBeUndefined();
  });

  it("stores queued Health sleep imports under the resolved session workspace when the payload has stale ids", async () => {
    const hostedSession = {
      ...session,
      userId: "00000000-0000-4000-8000-000000000002",
      workspaceId: "00000000-0000-4000-8000-000000000011"
    };
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        return statement.includes("returning id") ? { rows: [{ id: "event-1" }] } : { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await processActivityEvent(staleWorkspaceHealthSleepEvent(), hostedSession);

    const duplicateLookup = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("client_event_id = $3")
    );
    expect(duplicateLookup?.[1]).toEqual([
      hostedSession.workspaceId,
      hostedSession.userId,
      "local-health-sleep-1"
    ]);

    const activityInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into activity_events")
    );
    expect((activityInsert?.[1] as unknown[]).slice(0, 2)).toEqual([
      hostedSession.workspaceId,
      hostedSession.userId
    ]);

    const healthInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into health_sleep_segments")
    );
    expect((healthInsert?.[1] as unknown[]).slice(0, 2)).toEqual([
      hostedSession.workspaceId,
      hostedSession.userId
    ]);
  });

  it("checks clientEventId idempotency in the resolved session workspace when the payload has stale ids", async () => {
    const hostedSession = {
      ...session,
      userId: "00000000-0000-4000-8000-000000000002",
      workspaceId: "00000000-0000-4000-8000-000000000011"
    };
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("client_event_id = $3")) return { rows: [{ eventId: "event-existing", processingDisposition: "confirmed", timeEntryId: null }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent(staleWorkspaceHealthSleepEvent(), hostedSession);

    const duplicateLookup = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("client_event_id = $3")
    );
    expect(duplicateLookup?.[1]).toEqual([
      hostedSession.workspaceId,
      hostedSession.userId,
      "local-health-sleep-1"
    ]);
    expect(result).toEqual({
      eventId: "event-existing",
      processingDisposition: "confirmed",
      candidate: expect.objectContaining({ action: "create_review_item" }),
      duplicate: true
    });
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into activity_events"))
    ).toBeUndefined();
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it("does not duplicate auto-confirmed Health workout entries on clientEventId retry", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("client_event_id = $3")) return { rows: [{ eventId: "event-existing", processingDisposition: "confirmed", timeEntryId: null }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await processActivityEvent(
      {
        ...healthWorkoutEvent({ autoConfirm: true, description: "Walk" }),
        clientEventId: "healthkit-workout:workout-sample-1"
      },
      session
    );

    expect(result).toEqual({
      eventId: "event-existing",
      processingDisposition: "confirmed",
      candidate: expect.objectContaining({ action: "create_time_entry" }),
      duplicate: true
    });
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"))
    ).toBeUndefined();
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it("identifies a stale authenticated workspace foreign key failure", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("insert into activity_events")) {
          throw Object.assign(
            new Error(
              'insert or update on table "activity_events" violates foreign key constraint "activity_events_workspace_id_fkey"'
            ),
            { code: "23503", constraint: "activity_events_workspace_id_fkey" }
          );
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(processActivityEvent(healthSleepEvent(), session)).rejects.toThrow(
      /Authenticated session workspace is missing from public\.workspaces/
    );
    expect(client.query).toHaveBeenCalledWith("rollback");
  });

  it("identifies a missing health sleep table instead of throwing a generic sync failure", async () => {
    const client = healthClientWithFailure(
      Object.assign(new Error('relation "health_sleep_segments" does not exist'), { code: "42P01" })
    );
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(processActivityEvent(healthSleepEvent(), session)).rejects.toThrow(
      /public\.health_sleep_segments.*202607070001_health_sleep_segments\.sql/
    );
  });

  it("identifies a missing health sleep idempotency index", async () => {
    const client = healthClientWithFailure(
      Object.assign(
        new Error("there is no unique or exclusion constraint matching the ON CONFLICT specification"),
        { code: "42P10" }
      )
    );
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(processActivityEvent(healthSleepEvent(), session)).rejects.toThrow(
      /idx_health_sleep_segments_external_sample/
    );
    expect(client.query).toHaveBeenCalledWith("rollback");
  });
});

describe("review item resolution", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("accepts Health review candidates as completed entries with their suggested stop time", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("from review_items ri")) {
          return {
            rows: [
              {
                id: "review-1",
                eventId: "event-1",
                title: "Sleep",
                suggestedProjectId: null,
                suggestedCategoryId: healthCategoryId(),
                suggestedPlaceId: null,
                suggestedStartedAt: "2026-06-06T23:55:00.000Z",
                suggestedStoppedAt: "2026-06-07T06:27:00.000Z",
                confidence: "high",
                status: "open",
                eventSource: "health_sleep",
                eventType: "health_sleep_import"
              }
            ]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await resolveReviewItem("review-1", "accept", session);

    const entryInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into time_entries")
    );
    const reviewSelect = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("from review_items ri")
    );
    expect(reviewSelect?.[0]).toContain("pl.default_activity_description");
    expect(reviewSelect?.[0]).toContain("geofence_exit");
    expect(entryInsert?.[0]).toContain("'confirmed'");
    expect(entryInsert?.[0]).not.toContain("'accepted'");
    expect(entryInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      null,
      healthCategoryId(),
      null,
      "health_sleep",
      "high",
      "Sleep",
      "2026-06-06T23:55:00.000Z",
      "2026-06-07T06:27:00.000Z",
      "event-1"
    ]);
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it("accepts an old extended-sleep Review card by updating the stable Health entry", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        if (statement.includes("from review_items ri")) {
          return {
            rows: [{
              id: "review-extended",
              eventId: "event-extended",
              title: "Sleep",
              suggestedProjectId: null,
              suggestedCategoryId: sleepCategoryId(),
              suggestedPlaceId: null,
              suggestedStartedAt: "2026-07-31T21:53:00.000Z",
              suggestedStoppedAt: "2026-08-01T04:51:00.000Z",
              confidence: "high",
              status: "open",
              eventSource: "health_sleep",
              eventType: "health_sleep_import",
              rawPayload: { provider: "healthkit", sourceName: "Apple Watch" }
            }]
          };
        }
        if (statement.includes("created_from_event_id = $3")) return { rows: [] };
        if (statement.includes("matching_health_sleep_session")) {
          return {
            rows: [{
              id: "entry-sleep-existing",
              startedAt: "2026-07-31T21:53:00.000Z",
              stoppedAt: "2026-08-01T03:24:00.000Z",
              rawPayload: { provider: "healthkit", sourceName: "Apple Watch" }
            }]
          };
        }
        if (statement.startsWith("update time_entries")) {
          return {
            rows: [{
              id: "entry-sleep-existing",
              startedAt: values?.[3],
              stoppedAt: values?.[4]
            }]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(resolveReviewItem("review-extended", "accept", session)).resolves.toMatchObject({
      entryId: "entry-sleep-existing",
      duplicate: true,
      status: "accepted"
    });
    expect(client.query.mock.calls.some(([statement]) =>
      String(statement).includes("insert into time_entries")
    )).toBe(false);
    expect(client.query.mock.calls.find(([statement]) =>
      String(statement).startsWith("update time_entries")
    )?.[1]).toEqual([
      "entry-sleep-existing",
      session.workspaceId,
      session.userId,
      "2026-07-31T21:53:00.000Z",
      "2026-08-01T04:51:00.000Z"
    ]);
  });

  it("accepts commute reviews as category-only entries without descriptions", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("from review_items ri")) {
          return {
            rows: [
              {
                id: "review-commute",
                eventId: "event-commute",
                title: "Commute from Home to Office",
                status: "open",
                suggestedProjectId: null,
                suggestedCategoryId: commuteCategoryId(),
                suggestedPlaceId: null,
                suggestedStartedAt: "2026-07-06T08:00:00.000Z",
                suggestedStoppedAt: "2026-07-06T08:42:00.000Z",
                confidence: "medium",
                eventSource: "location_learning",
                eventType: "commute_detected"
              }
            ]
          };
        }
        if (statement.includes("created_from_event_id = $3")) return { rows: [] };
        if (statement.includes("insert into time_entries")) return { rows: [{ id: "entry-commute" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await resolveReviewItem("review-commute", "accept", session);

    const entryInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into time_entries")
    );
    expect(entryInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      null,
      commuteCategoryId(),
      null,
      "location_learning",
      "medium",
      null,
      "2026-07-06T08:00:00.000Z",
      "2026-07-06T08:42:00.000Z",
      "event-commute"
    ]);
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it("accepts one-off location reviews without turning the place label into an activity description", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        void values;
        if (statement.includes("from review_items ri")) {
          return {
            rows: [{
              id: "review-one-off",
              eventId: "event-one-off",
              title: "Example Grocer",
              status: "open",
              suggestedProjectId: null,
              suggestedCategoryId: null,
              suggestedPlaceId: null,
              suggestedStartedAt: "2026-07-06T09:00:00.000Z",
              suggestedStoppedAt: "2026-07-06T10:15:00.000Z",
              confidence: "low",
              eventSource: "location_learning",
              eventType: "unknown_stay",
              rawPayload: { evidenceKind: "one_off_activity" }
            }]
          };
        }
        if (statement.includes("created_from_event_id = $3")) return { rows: [] };
        if (statement.includes("insert into time_entries")) return { rows: [{ id: "entry-one-off" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await resolveReviewItem("review-one-off", "accept", session);

    const entryInsert = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("insert into time_entries")
    );
    expect(entryInsert?.[1]).toEqual([
      session.workspaceId,
      session.userId,
      null,
      null,
      null,
      "location_learning",
      "low",
      null,
      "2026-07-06T09:00:00.000Z",
      "2026-07-06T10:15:00.000Z",
      "event-one-off"
    ]);
  });

  it("ignores a legacy review item once without writing an automation rule", async () => {
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("from review_items ri")) {
          return {
            rows: [
              {
                id: "review-ignore",
                eventId: "event-ignore",
                title: "Station pickup",
                status: "open",
                suggestedProjectId: null,
                suggestedCategoryId: categoryId(),
                suggestedPlaceId: placeId(),
                suggestedStartedAt: "2026-07-04T19:09:00.000Z",
                suggestedStoppedAt: "2026-07-04T19:46:00.000Z",
                confidence: "medium_high",
                eventSource: "geofence_specific",
                eventType: "geofence_exit"
              }
            ]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(resolveReviewItem("review-ignore", "ignore_once", session)).resolves.toMatchObject({
      ok: true,
      action: "ignore_once",
      status: "ignored"
    });

    const reviewSelect = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("from review_items ri")
    );
    expect(reviewSelect?.[0]).toContain('p.id as "suggestedProjectId"');
    expect(reviewSelect?.[0]).toContain('c.id as "suggestedCategoryId"');
    expect(reviewSelect?.[0]).toContain('pl.id as "suggestedPlaceId"');
    expect(reviewSelect?.[0]).toContain("ae.workspace_id = ri.workspace_id");
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("update review_items"), [
      "review-ignore",
      session.workspaceId,
      "ignored",
      "once",
      session.userId
    ]);
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("automation_rules"))).toBe(false);
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("insert into time_entries"))).toBe(false);
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it.each(["always_ignore_source", "create_rule"])(
    "rejects the removed %s review action as invalid without touching the review item",
    async (action) => {
      const client = {
        query: vi.fn(async (statement: string) => {
          void statement;
          return { rows: [] };
        }),
        release: vi.fn()
      };
      mocks.pool.connect.mockResolvedValueOnce(client);

      await expect(resolveReviewItem("review-removed", action, session)).rejects.toMatchObject({
        code: "invalid_action",
        status: 400
      });
      // Rejected before any database work: a 400 even when the database is unavailable.
      expect(mocks.pool.connect).not.toHaveBeenCalled();
      expect(client.query).not.toHaveBeenCalled();
    }
  );

  it("marks duplicate event-created review candidates accepted without creating a second entry", async () => {
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("from review_items ri")) {
          return {
            rows: [
              {
                id: "review-duplicate",
                eventId: "event-duplicate",
                title: "Walk",
                status: "open",
                suggestedProjectId: null,
                suggestedCategoryId: healthCategoryId(),
                suggestedPlaceId: null,
                suggestedStartedAt: "2026-07-04T19:09:00.000Z",
                suggestedStoppedAt: "2026-07-04T19:46:00.000Z",
                confidence: "high",
                eventSource: "health_workout",
                eventType: "health_workout_import"
              }
            ]
          };
        }
        if (statement.includes("created_from_event_id = $3")) {
          return { rows: [{ id: "entry-existing" }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    const result = await resolveReviewItem("review-duplicate", "accept", session);

    expect(result).toMatchObject({ ok: true, duplicate: true, entryId: "entry-existing" });
    expect(
      client.query.mock.calls.find(([statement]) => String(statement).includes("insert into time_entries"))
    ).toBeUndefined();
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("set status = $3"),
      ["review-duplicate", session.workspaceId, "accepted", null, session.userId]
    );
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it("treats already-resolved review candidates as idempotent success", async () => {
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("from review_items ri")) {
          return {
            rows: [
              {
                id: "review-accepted",
                eventId: "event-accepted",
                title: "Walk",
                status: "accepted",
                suggestedProjectId: null,
                suggestedCategoryId: healthCategoryId(),
                suggestedPlaceId: null,
                suggestedStartedAt: "2026-07-04T19:09:00.000Z",
                suggestedStoppedAt: "2026-07-04T19:46:00.000Z",
                confidence: "high",
                eventSource: "health_workout",
                eventType: "health_workout_import"
              }
            ]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(resolveReviewItem("review-accepted", "accept", session)).resolves.toMatchObject({
      ok: true,
      alreadyResolved: true,
      status: "accepted"
    });
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it("returns a structured locked error when Health reprocess is holding the review row", async () => {
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("from review_items ri")) {
          throw Object.assign(new Error("could not obtain lock on row in relation review_items"), {
            code: "55P03"
          });
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(resolveReviewItem("review-locked", "accept", session)).rejects.toMatchObject({
      code: "review_item_locked",
      status: 409
    });
    const reviewSelect = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("from review_items ri")
    );
    expect(reviewSelect?.[0]).toContain("nowait");
    expect(client.query).toHaveBeenCalledWith("rollback");
  });
});

describe("time entry deletion", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // One transaction, so a deleted block's "?" (a timer that ran into a trip) goes with it.
  const deleteClient = (rowCount: number) => {
    const client = { query: vi.fn().mockResolvedValue({ rowCount, rows: [] }), release: vi.fn() };
    mocks.pool.connect.mockResolvedValueOnce(client);
    return client;
  };

  it("hard-deletes active or completed entries in the current user workspace scope", async () => {
    const client = deleteClient(1);

    await expect(deleteTimeEntry("entry-1", session)).resolves.toEqual({
      id: "entry-1",
      deleted: true
    });

    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("delete from time_entries where id = $1 and workspace_id = $2 and user_id = $3"),
      ["entry-1", session.workspaceId, session.userId]
    );
    expect(client.query.mock.calls[1][0]).not.toContain("stopped_at");
    expect(client.query).toHaveBeenCalledWith("commit");
    expect(client.release).toHaveBeenCalled();
  });

  it("does not delete entries outside the current user or workspace scope", async () => {
    const client = deleteClient(0);

    await expect(deleteTimeEntry("other-entry", session)).rejects.toBeInstanceOf(TimeEntryNotFoundError);

    expect(client.query).toHaveBeenCalledWith(
      expect.any(String),
      ["other-entry", session.workspaceId, session.userId]
    );
    expect(client.query).toHaveBeenCalledWith("rollback");
  });

  it("deletes a complete scoped group in one transaction", async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: "entry-1" }, { id: "entry-2" }] })
        .mockResolvedValueOnce({ rows: [{ id: "entry-1" }, { id: "entry-2" }] })
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(deleteTimeEntries(["entry-1", "entry-2"], session)).resolves.toEqual({
      ids: ["entry-1", "entry-2"],
      deletedCount: 2
    });
    expect(client.query).toHaveBeenCalledWith("commit");
    expect(client.release).toHaveBeenCalled();
  });

  it("rolls back rather than partially deleting an incomplete group", async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: "entry-1" }] })
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(deleteTimeEntries(["entry-1", "entry-2"], session))
      .rejects.toBeInstanceOf(TimeEntryNotFoundError);
    expect(client.query).toHaveBeenCalledWith("rollback");
    expect(client.query.mock.calls.some(([statement]) => String(statement).startsWith("delete from"))).toBe(false);
  });
});

describe("grouped time entry descriptions", () => {
  beforeEach(() => vi.resetAllMocks());

  it("updates every completed scoped entry in one transaction", async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [
            { id: "entry-1", stoppedAt: "2026-08-11T09:00:00.000Z" },
            { id: "entry-2", stoppedAt: "2026-08-11T10:00:00.000Z" }
          ]
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: "entry-1" }, { id: "entry-2" }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(updateTimeEntryDescriptions(["entry-1", "entry-2"], "Planning", session))
      .resolves.toEqual({ ids: ["entry-1", "entry-2"], updatedCount: 2 });
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("set description = $2"),
      [["entry-1", "entry-2"], "Planning", session.workspaceId, session.userId]
    );
    // Recorded as a details edit, so it never reads as a legacy end edit (Codex r4 on #531).
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("insert into audit_log"),
      [["entry-1", "entry-2"], session.workspaceId, session.userId, [], null]
    );
    expect(client.query).toHaveBeenCalledWith("commit");
    expect(client.release).toHaveBeenCalled();
  });

  it("rolls back without updating when an entry is outside the session scope", async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: "entry-1", stoppedAt: "2026-08-11T09:00:00.000Z" }] })
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(updateTimeEntryDescriptions(["entry-1", "entry-2"], "Planning", session))
      .rejects.toBeInstanceOf(TimeEntryNotFoundError);
    expect(client.query).toHaveBeenCalledWith("rollback");
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("set description"))).toBe(false);
  });

  it("rolls back without updating when the group includes a running entry", async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [
            { id: "entry-1", stoppedAt: "2026-08-11T09:00:00.000Z" },
            { id: "entry-2", stoppedAt: null }
          ]
        })
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(updateTimeEntryDescriptions(["entry-1", "entry-2"], null, session))
      .rejects.toEqual(expect.objectContaining({
        name: "TimeEntryValidationError",
        message: "Grouped descriptions can only update completed blocks."
      }));
    expect(client.query).toHaveBeenCalledWith("rollback");
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("set description"))).toBe(false);
  });

  it("rolls back if the guarded update does not return the complete locked group", async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [
            { id: "entry-1", stoppedAt: "2026-08-11T09:00:00.000Z" },
            { id: "entry-2", stoppedAt: "2026-08-11T10:00:00.000Z" }
          ]
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: "entry-1" }] })
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(updateTimeEntryDescriptions(["entry-1", "entry-2"], "Planning", session))
      .rejects.toBeInstanceOf(TimeEntryNotFoundError);
    expect(client.query).toHaveBeenCalledWith("rollback");
    expect(client.query).not.toHaveBeenCalledWith("commit");
  });

  it("rejects a duplicate-only target before opening a transaction", async () => {
    await expect(updateTimeEntryDescriptions(["entry-1", "entry-1"], "Planning", session))
      .rejects.toEqual(expect.objectContaining({ message: "Choose at least two grouped blocks." }));
    expect(mocks.pool.connect).not.toHaveBeenCalled();
  });
});

describe("time entry partial timestamp validation", () => {
  beforeEach(() => vi.resetAllMocks());

  it("validates a stoppedAt-only update against the stored start inside the transaction", async () => {
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("for update")) return { rows: [{ id: "entry-1" }] };
        if (statement.includes('select started_at as "startedAt"')) {
          return {
            rows: [{
              startedAt: "2026-08-02T10:00:00.000Z",
              stoppedAt: "2026-08-02T11:00:00.000Z"
            }]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(updateTimeEntry("entry-1", {
      stoppedAt: "2026-08-02T09:00:00.000Z"
    }, session)).rejects.toEqual(expect.objectContaining({
      name: "TimeEntryValidationError",
      message: "Finish time must be after the start time."
    }));
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("update time_entries"))).toBe(false);
    expect(client.query).toHaveBeenCalledWith("rollback");
    expect(client.release).toHaveBeenCalled();
  });

  it("persists a future finish for a completed stoppedAt-only update", async () => {
    const startedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const stoppedAt = new Date(Date.now() + 60_000).toISOString();
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("for update")) return { rows: [{ id: "entry-1" }] };
        if (statement.includes('select started_at as "startedAt"')) {
          return { rows: [{ startedAt, stoppedAt: null }] };
        }
        if (statement.includes("update time_entries")) {
          return { rows: [{ id: "entry-1", updatedAt: stoppedAt }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(updateTimeEntry("entry-1", { stoppedAt }, session)).resolves.toEqual({
      id: "entry-1",
      updatedAt: stoppedAt
    });
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("update time_entries"),
      expect.arrayContaining(["entry-1", stoppedAt])
    );
    expect(client.query).toHaveBeenCalledWith("commit");
  });

  it("persists a valid stoppedAt-only update while preserving the stored start", async () => {
    const startedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const stoppedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("for update")) return { rows: [{ id: "entry-1" }] };
        if (statement.includes('select started_at as "startedAt"')) {
          return { rows: [{ startedAt, stoppedAt: null }] };
        }
        if (statement.includes("update time_entries")) {
          return { rows: [{ id: "entry-1", updatedAt: stoppedAt }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(updateTimeEntry("entry-1", { stoppedAt }, session)).resolves.toEqual({
      id: "entry-1",
      updatedAt: stoppedAt
    });
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("update time_entries"),
      expect.arrayContaining(["entry-1", stoppedAt])
    );
    expect(client.query).toHaveBeenCalledWith("commit");
  });
});

describe("time entry tag transactions", () => {
  beforeEach(() => vi.resetAllMocks());

  it("preserves one-time labels for ordinary edits and clears them for explicit saved-place edits", async () => {
    const client = {
      query: vi.fn(async (statement: string, _values?: unknown[]) => {
        if (statement.includes("for update")) return { rows: [{ id: "entry-1" }] };
        if (statement.includes('"legacyPersonSetEnd"')) {
          return { rows: [{ startedAt: "2026-08-12T10:00:00.000Z", stoppedAt: "2026-08-12T11:00:00.000Z", endChanged: false, legacyPersonSetEnd: false }] };
        }
        if (statement.includes("update time_entries")) {
          return { rows: [{ id: "entry-1", updatedAt: "2026-08-12T12:00:00.000Z" }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);
    await updateTimeEntry("entry-1", { description: "Dinner" }, session);
    const ordinaryUpdate = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("update time_entries")
    );
    expect(String(ordinaryUpdate?.[0])).toContain("place_label = case when $6 then null else place_label end");
    expect(ordinaryUpdate?.[1]?.[5]).toBe(false);

    vi.resetAllMocks();
    const savedPlaceClient = {
      query: vi.fn(async (statement: string, _values?: unknown[]) => {
        if (statement.includes("as available")) return { rows: [{ available: true }] };
        if (statement.includes("for update")) return { rows: [{ id: "entry-1" }] };
        if (statement.includes('"legacyPersonSetEnd"')) {
          return { rows: [{ startedAt: "2026-08-12T10:00:00.000Z", stoppedAt: "2026-08-12T11:00:00.000Z", endChanged: false, legacyPersonSetEnd: false }] };
        }
        if (statement.includes("update time_entries")) {
          return { rows: [{ id: "entry-1", updatedAt: "2026-08-12T12:01:00.000Z" }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(savedPlaceClient);
    await updateTimeEntry("entry-1", {
      placeId: "30000000-0000-4000-8000-000000000003"
    }, session);
    const savedUpdate = savedPlaceClient.query.mock.calls.find(([statement]) =>
      String(statement).includes("update time_entries")
    );
    expect(savedUpdate?.[1]?.[5]).toBe(true);
  });

  it("saves an overlapping manual edit without querying for a time conflict", async () => {
    const client = {
      query: vi.fn(async (statement: string, values?: unknown[]) => {
        if (statement.includes("for update")) return { rows: [{ id: "entry-1" }] };
        if (statement.includes("update time_entries")) {
          return { rows: [{ id: "entry-1", updatedAt: "2026-07-27T12:00:00.000Z" }] };
        }
        if (statement.includes('select started_at as "startedAt"')) {
          return {
            rows: [{
              startedAt: "2026-07-27T10:00:00.000Z",
              stoppedAt: "2026-07-27T11:00:00.000Z"
            }]
          };
        }
        if (statement.includes("from tags") && statement.includes("normalized_name")) return { rows: [] };
        if (statement.includes("insert into tags")) {
          const normalizedName = String(values?.[2]);
          return {
            rows: [{
              id: normalizedName === "planning" ? tagId() : secondTagId(),
              name: values?.[1],
              normalizedName
            }]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(updateTimeEntry("entry-1", {
      description: "Draft plan #Planning #deep-work",
      startedAt: "2026-07-27T10:00:00.000Z",
      stoppedAt: "2026-07-27T11:00:00.000Z",
      tagNames: ["Planning", "Deep work", "planning"]
    }, session)).resolves.toEqual({
      id: "entry-1",
      updatedAt: "2026-07-27T12:00:00.000Z"
    });

    expect(client.query.mock.calls[0][0]).toBe("begin");
    const updateCall = client.query.mock.calls.find(([statement]) =>
      String(statement).includes("update time_entries")
    );
    expect(updateCall?.[1]).toEqual(expect.arrayContaining([
      "entry-1",
      "Draft plan #Planning #deep-work",
      session.workspaceId,
      session.userId
    ]));
    expect(String(updateCall?.[0])).toContain("user_edited_at = now()");
    expect(client.query.mock.calls.filter(([statement]) => String(statement).includes("insert into tags"))).toHaveLength(2);
    expect(client.query.mock.calls.some(([statement]) => String(statement).includes("delete from time_entry_tags"))).toBe(true);
    expect(client.query.mock.calls.filter(([statement]) => String(statement).includes("insert into time_entry_tags"))).toHaveLength(2);
    expect(client.query.mock.calls.some(([statement]) => (
      String(statement).includes("started_at <") && String(statement).includes("coalesce(stopped_at")
    ))).toBe(false);
    expect(client.query.mock.calls.at(-1)?.[0]).toBe("commit");
  });

  it("creates an overlapping manual entry without querying for a time conflict", async () => {
    const client = {
      query: vi.fn(async (statement: string) => {
        if (statement.includes("insert into activity_events")) return { rows: [{ id: "event-1" }] };
        if (statement.includes("insert into time_entries")) return { rows: [{ id: "entry-1" }] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    mocks.pool.connect.mockResolvedValueOnce(client);

    await expect(createManualEntry({
      description: "Call during a walk",
      startedAt: "2026-07-27T10:00:00.000Z",
      stoppedAt: "2026-07-27T11:00:00.000Z"
    }, session)).resolves.toEqual({ id: "entry-1", replayed: false });

    const statements = client.query.mock.calls.map(([statement]) => String(statement));
    expect(statements.some((statement) => statement.includes("insert into activity_events"))).toBe(true);
    expect(statements.some((statement) => statement.includes("insert into time_entries"))).toBe(true);
    expect(statements.some((statement) => (
      statement.includes("started_at <") && statement.includes("coalesce(stopped_at")
    ))).toBe(false);
    expect(client.query.mock.calls.at(-1)?.[0]).toBe("commit");
  });
});

function categoryId() {
  return "20000000-0000-4000-8000-000000000001";
}

function healthCategoryId() {
  return "20000000-0000-4000-8000-000000000004";
}

function sleepCategoryId() {
  return "20000000-0000-4000-8000-000000000008";
}

function commuteCategoryId() {
  return "20000000-0000-4000-8000-000000000009";
}

function tagId() {
  return "50000000-0000-4000-8000-000000000001";
}

function secondTagId() {
  return "50000000-0000-4000-8000-000000000002";
}

function placeId(seed = "default") {
  if (seed === "home") return "30000000-0000-4000-8000-000000000010";
  if (seed === "work") return "30000000-0000-4000-8000-000000000011";
  return "30000000-0000-4000-8000-000000000001";
}

function reprocessClient(reviewRows: Array<Record<string, unknown>>) {
  return {
    query: vi.fn(async (statement: string, values?: unknown[]) => {
      if (statement.includes("from review_items ri") && !statement.includes("count(*)")) {
        if (Array.isArray(values?.[2])) return { rows: reviewRows.filter(row => (values![2] as string[]).includes(row.id as string)) };
        if (statement.includes("not (ae.raw_payload ?")) return { rows: reviewRows.filter(row => row.eventType === "health_sleep_import") };
        return { rows: reviewRows };
      }
      if (statement.includes("from categories")) {
        return { rows: [{ id: values?.[1] === "Sleep" || values?.[1] === "sleep" ? sleepCategoryId() : healthCategoryId() }] };
      }
      if (statement.includes("created_from_event_id = $3")) return { rows: [] };
      if (statement.includes("health_covering_entry")) return { rows: [] };
      if (statement.includes("started_at < $4::timestamptz")) return { rows: [] };
      return { rows: [] };
    }),
    release: vi.fn()
  };
}

function healthWorkoutReviewRow(overrides: {
  id?: string;
  eventId?: string;
  startedAt?: string;
  stoppedAt?: string;
  durationSeconds?: number;
  suggestedCategoryId?: string | null;
  eventCategoryId?: string | null;
  workoutType?: string | null;
} = {}) {
  const startedAt = overrides.startedAt ?? "2026-07-04T19:09:00.000Z";
  const stoppedAt = overrides.stoppedAt ?? "2026-07-04T19:46:00.000Z";
  const rawPayload: Record<string, unknown> = {
    provider: "healthkit",
    externalSampleId: overrides.eventId ?? "event-walk",
    startedAt,
    stoppedAt,
    durationSeconds: overrides.durationSeconds ?? 37 * 60
  };
  if (overrides.workoutType !== null) {
    rawPayload.workoutType = overrides.workoutType ?? "walking";
  }
  return {
    id: overrides.id ?? "review-walk",
    eventId: overrides.eventId ?? "event-walk",
    title: "Walk",
    suggestedProjectId: null,
    suggestedCategoryId: overrides.suggestedCategoryId ?? null,
    suggestedPlaceId: null,
    suggestedStartedAt: startedAt,
    suggestedStoppedAt: stoppedAt,
    confidence: "high",
    eventSource: "health_workout",
    eventType: "health_workout_import",
    eventCategoryId: overrides.eventCategoryId ?? null,
    rawPayload
  };
}

function healthSleepReviewRow(overrides: {
  id?: string;
  eventId?: string;
  startedAt?: string;
  stoppedAt?: string;
  durationSeconds?: number;
  suggestedCategoryId?: string | null;
  eventCategoryId?: string | null;
} = {}) {
  const startedAt = overrides.startedAt ?? "2026-07-06T23:55:00.000Z";
  const stoppedAt = overrides.stoppedAt ?? "2026-07-07T06:27:00.000Z";
  return {
    id: overrides.id ?? "review-sleep",
    eventId: overrides.eventId ?? "event-sleep",
    title: "Sleep",
    suggestedProjectId: null,
    suggestedCategoryId: overrides.suggestedCategoryId ?? null,
    suggestedPlaceId: null,
    suggestedStartedAt: startedAt,
    suggestedStoppedAt: stoppedAt,
    confidence: "high",
    eventSource: "health_sleep",
    eventType: "health_sleep_import",
    eventCategoryId: overrides.eventCategoryId ?? null,
    rawPayload: {
      provider: "healthkit",
      externalSampleId: overrides.eventId ?? "event-sleep",
      startedAt,
      stoppedAt,
      durationSeconds: overrides.durationSeconds ?? 23520
    }
  };
}

function healthSleepReconciliationClient(input: {
  existingStartedAt: string;
  existingStoppedAt: string;
}) {
  return {
    query: vi.fn(async (statement: string, values?: unknown[]) => {
      if (statement.includes("matching_health_sleep_session")) {
        return {
          rows: [{
            id: "entry-sleep-existing",
            startedAt: input.existingStartedAt,
            stoppedAt: input.existingStoppedAt,
            rawPayload: { provider: "healthkit", sourceName: "Apple Watch" }
          }]
        };
      }
      if (statement.includes("insert into activity_events")) {
        return { rows: [{ id: "event-update" }] };
      }
      if (statement.startsWith("update time_entries")) {
        return {
          rows: [{
            id: "entry-sleep-existing",
            startedAt: values?.[3],
            stoppedAt: values?.[4]
          }]
        };
      }
      return { rows: [] };
    }),
    release: vi.fn()
  };
}

function healthSleepAmbiguityClient(input: {
  source: string;
  includeHealthMatchCandidate?: boolean;
  existingSourceName?: string;
}) {
  return {
    query: vi.fn(async (statement: string) => {
      if (statement.includes("matching_health_sleep_session")) {
        return {
          rows: input.includeHealthMatchCandidate
            ? [{
              id: "entry-overlap",
              startedAt: "2026-06-06T23:55:00.000Z",
              stoppedAt: "2026-06-07T06:27:00.000Z",
              rawPayload: {
                provider: "healthkit",
                sourceName: input.existingSourceName ?? "Apple Watch"
              }
            }]
            : []
        };
      }
      if (statement.includes("insert into activity_events")) {
        return { rows: [{ id: "event-ambiguous" }] };
      }
      if (statement.includes("unsafe_health_sleep_collision") && input.source === "manual_app") return { rows: [] };
      if (statement.includes("insert into time_entries")) return { rows: [{ id: "new-health-sleep" }] };
      if (statement.includes("from time_entries te")) {
        return {
          rows: [{
            id: "entry-overlap",
            description: "Sleep",
            source: input.source,
            reviewStatus: "confirmed",
            startedAt: "2026-06-06T23:55:00.000Z",
            stoppedAt: "2026-06-07T06:27:00.000Z",
            categoryName: "Sleep",
            stoppedAtIsNull: false
          }]
        };
      }
      return { rows: [] };
    }),
    release: vi.fn()
  };
}

function healthClientWithFailure(error: Error & { code?: string }) {
  return {
    query: vi.fn(async (statement: string, values?: unknown[]) => {
      void values;
      if (statement.includes("health_sleep_segments")) throw error;
      return statement.includes("returning id") ? { rows: [{ id: "event-1" }] } : { rows: [] };
    }),
    release: vi.fn()
  };
}

function healthSleepEvent(overrides: {
  autoConfirm?: boolean;
  durationSeconds?: number;
  externalSampleId?: string;
  sourceName?: string;
  startedAt?: string;
  stoppedAt?: string;
} = {}) {
  const startedAt = overrides.startedAt ?? "2026-06-06T23:55:00.000Z";
  const stoppedAt = overrides.stoppedAt ?? "2026-06-07T06:27:00.000Z";
  const rawPayload: Record<string, unknown> = {
    provider: "healthkit",
    externalSampleId: overrides.externalSampleId ?? "sleep-session-1",
    sleepStage: "asleep_unspecified",
    startedAt,
    stoppedAt,
    sourceName: overrides.sourceName ?? "Apple Watch",
    samples: [
      {
        externalSampleId: "sleep-core-1",
        sleepStage: "asleep_core",
        startedAt: "2026-06-06T23:55:00.000Z",
        stoppedAt: "2026-06-07T02:15:00.000Z",
        sourceName: "Apple Watch",
        sample: { uuid: "sleep-core-1" }
      },
      {
        externalSampleId: "sleep-deep-1",
        sleepStage: "asleep_deep",
        startedAt: "2026-06-07T02:15:00.000Z",
        stoppedAt: "2026-06-07T03:10:00.000Z",
        sourceName: "Apple Watch",
        sample: { uuid: "sleep-deep-1" }
      },
      {
        externalSampleId: "sleep-rem-1",
        sleepStage: "asleep_rem",
        startedAt: "2026-06-07T03:10:00.000Z",
        stoppedAt: "2026-06-07T06:27:00.000Z",
        sourceName: "Apple Watch",
        sample: { uuid: "sleep-rem-1" }
      }
    ]
  };
  if (typeof overrides.autoConfirm === "boolean") rawPayload.autoConfirm = overrides.autoConfirm;
  if (typeof overrides.durationSeconds === "number") rawPayload.durationSeconds = overrides.durationSeconds;

  return {
    source: "health_sleep",
    type: "health_sleep_import",
    occurredAt: new Date(startedAt),
    description: "Sleep",
    rawPayload
  };
}

function healthWorkoutEvent(overrides: {
  autoConfirm?: boolean;
  description?: string;
  durationSeconds?: number;
  stoppedAt?: string;
  workoutType?: string;
} = {}) {
  const durationSeconds = overrides.durationSeconds ?? 3858.122684240341;
  const stoppedAt = overrides.stoppedAt ?? "2026-06-07T07:43:18.000Z";
  const workoutType = overrides.workoutType ?? "walking";
  return {
    source: "health_workout",
    type: "health_workout_import",
    occurredAt: new Date("2026-06-07T06:39:00.000Z"),
    description: overrides.description ?? "Workout walking",
    rawPayload: {
      provider: "healthkit",
      externalSampleId: "workout-sample-1",
      workoutType,
      startedAt: "2026-06-07T06:39:00.000Z",
      stoppedAt,
      durationSeconds,
      distanceMeters: 5123.75,
      energyKcal: 284.5,
      autoConfirm: overrides.autoConfirm ?? false,
      sourceName: "Apple Watch",
      sample: {
        uuid: "workout-sample-1"
      }
    }
  };
}

function staleWorkspaceHealthSleepEvent() {
  return {
    ...healthSleepEvent(),
    workspaceId: "00000000-0000-4000-8000-000000000010",
    userId: "00000000-0000-4000-8000-000000000001",
    clientEventId: "local-health-sleep-1",
    rawPayload: {
      ...healthSleepEvent().rawPayload,
      workspaceId: "00000000-0000-4000-8000-000000000010"
    }
  };
}
