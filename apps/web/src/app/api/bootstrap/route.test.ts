import { beforeEach, describe, expect, it, vi } from "vitest";

const session = {
  userId: "00000000-0000-4000-8000-000000000001",
  workspaceId: "00000000-0000-4000-8000-000000000010",
  authMode: "provider" as const,
  scopes: ["app:read", "app:write", "events:write"]
};

const mocks = vi.hoisted(() => ({
  resolveRequestSession: vi.fn(),
  getBootstrapData: vi.fn(),
  getPlacesBootstrap: vi.fn(),
  getDashboardRevision: vi.fn(),
  scheduleLiveActivityRetry: vi.fn(),
  readLocationHistoryMarker: vi.fn()
}));

vi.mock("@/lib/ingest-auth", () => ({
  resolveRequestSession: mocks.resolveRequestSession
}));

vi.mock("@/lib/queries", () => ({
  getBootstrapData: mocks.getBootstrapData,
  getPlacesBootstrap: mocks.getPlacesBootstrap
}));

vi.mock("@/lib/live-activity-post-response", () => ({
  scheduleLiveActivityRetry: mocks.scheduleLiveActivityRetry
}));

vi.mock("@/lib/dashboard-revision", () => ({
  getDashboardRevision: mocks.getDashboardRevision
}));

vi.mock("@/lib/location/location-history-marker", () => ({
  readLocationHistoryMarker: mocks.readLocationHistoryMarker
}));

const { GET } = await import("./route");

describe("/api/bootstrap", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.DAYFRAME_LOCATION_ROLLOUT_MODE = "v2_shadow";
    mocks.resolveRequestSession.mockResolvedValue(session);
    mocks.getDashboardRevision.mockResolvedValue("current-revision");
    mocks.getBootstrapData.mockResolvedValue({
      user: { id: session.userId },
      tags: [
        { id: "50000000-0000-4000-8000-000000000001", name: "Planning", normalizedName: "planning", usageCount: 1 }
      ],
      activeEntry: {
        id: "80000000-0000-4000-8000-000000000001",
        tagNames: ["Planning"],
        tags: [{ id: "50000000-0000-4000-8000-000000000001", name: "Planning", normalizedName: "planning" }]
      },
      places: [
        {
          id: "30000000-0000-4000-8000-000000000001",
          name: "Kids' school",
          latitude: 51.5,
          longitude: -0.12,
          radiusMeters: 100,
          priority: 5,
          defaultProjectId: null,
          defaultProjectName: null,
          defaultCategoryId: "20000000-0000-4000-8000-000000000001",
          defaultCategoryName: "Family",
          defaultActivityDescription: "School drop-off/pickup",
          autoStart: false
        }
      ]
    });
  });

  it("keeps Live Activity repair available without loading an unchanged dashboard", async () => {
    const response = await GET(new Request("https://dayframe.test/api/bootstrap?date=2026-10-21", {
      headers: { "x-dayframe-dashboard-scope": "1", "x-dayframe-dashboard-revision": "current-revision" }
    }));

    expect(response.status).toBe(204);
    expect(response.headers.get("x-dayframe-dashboard-revision")).toBe("current-revision");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(mocks.getDashboardRevision).toHaveBeenCalledWith(session, expect.stringContaining("2026-10-21"));
    expect(mocks.getBootstrapData).not.toHaveBeenCalled();
    expect(mocks.scheduleLiveActivityRetry).toHaveBeenCalledWith(session);
  });

  it("tells a phone that keeps readings about the last Clear history, and reads nothing for it otherwise", async () => {
    mocks.readLocationHistoryMarker.mockResolvedValue("2026-12-30T12:00:00.000Z");
    const phone = () => GET(new Request("https://dayframe.test/api/bootstrap", {
      headers: { "x-dayframe-bootstrap-scope": "mobile", "x-dayframe-dashboard-scope": "1" }
    }));
    expect(await (await phone()).json()).toMatchObject({ locationHistoryMarker: "2026-12-30T12:00:00.000Z" });
    // Part of what makes a dashboard unchanged, so a clearing elsewhere is never answered with 204.
    expect(mocks.getDashboardRevision.mock.calls[0]![1]).toContain("2026-12-30T12:00:00.000Z");
    mocks.readLocationHistoryMarker.mockClear();
    await GET(new Request("https://dayframe.test/api/bootstrap"));
    vi.stubEnv("DAYFRAME_LOCATION_SAVED_PLACES_ONLY", "1");
    try {
      expect(await (await phone()).json()).not.toHaveProperty("locationHistoryMarker");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(mocks.readLocationHistoryMarker).not.toHaveBeenCalled();
  });

  it("loads compact recent history and the requested archive when the marker changes", async () => {
    const response = await GET(new Request("https://dayframe.test/api/bootstrap?date=2026-10-21&calendarWeek=2026-06-12&calendarTz=Europe%2FLondon", {
      headers: {
        "x-dayframe-bootstrap-scope": "mobile", "x-dayframe-dashboard-scope": "1",
        "x-dayframe-dashboard-revision": "old-revision"
      }
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ dashboardRevision: "current-revision" });
    expect(mocks.getBootstrapData).toHaveBeenCalledWith(session, expect.objectContaining({
      compactHistory: true, mobileView: true, calendarArchive: { week: "2026-06-08", timeZone: "Europe/London" }
    }));
    expect(mocks.getDashboardRevision.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.getBootstrapData.mock.invocationCallOrder[0]);
  });

  it("skips timeline reads and timer push work for the places scope", async () => {
    const data = {
      user: { id: session.userId },
      workspace: { id: session.workspaceId },
      places: [],
      categories: [],
      learnedPlaces: [],
      savedPlaceVisitsOnly: false
    };
    mocks.getPlacesBootstrap.mockResolvedValue(data);

    const response = await GET(new Request("https://dayframe.test/api/bootstrap?scope=places"));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual(data);
    expect(mocks.getPlacesBootstrap).toHaveBeenCalledWith(session);
    expect(mocks.getBootstrapData).not.toHaveBeenCalled();
    expect(mocks.scheduleLiveActivityRetry).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps saved-place capture active with either trip preference (%s)", async (logTripsAutomatically) => {
    vi.stubEnv("DAYFRAME_LOCATION_SAVED_PLACES_ONLY", "1");
    mocks.getBootstrapData.mockResolvedValueOnce({ user: { id: session.userId, logTripsAutomatically } });
    try {
      const response = await GET(new Request("https://dayframe.test/api/bootstrap"));
      expect(await response.json()).toMatchObject({ savedPlaceVisitsOnly: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("includes place default activity descriptions in bootstrap places", async () => {
    const response = await GET(new Request("https://dayframe.test/api/bootstrap"));
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(payload.places[0].defaultActivityDescription).toBe("School drop-off/pickup");
    expect(payload.locationRolloutMode).toBe("v2_shadow");
    expect(mocks.getBootstrapData).toHaveBeenCalledWith(session, { selectedDate: null, timeZone: null });
    expect(mocks.scheduleLiveActivityRetry).toHaveBeenCalledWith(session);
  });

  it("serializes normalized tag records and active-entry associations without replacing legacy tagNames", async () => {
    const response = await GET(new Request("https://dayframe.test/api/bootstrap"));
    const payload = await response.json();

    expect(payload.tags[0]).toEqual(expect.objectContaining({
      name: "Planning",
      normalizedName: "planning",
      usageCount: 1
    }));
    expect(payload.activeEntry.tags[0].normalizedName).toBe("planning");
    expect(payload.activeEntry.tagNames).toEqual(["Planning"]);
  });
  it("uses the lean mobile bootstrap only for a client that requests it", async () => {
    await GET(new Request("https://dayframe.test/api/bootstrap", {
      headers: { "x-dayframe-bootstrap-scope": "mobile" }
    }));
    expect(mocks.getBootstrapData).toHaveBeenCalledWith(session, {
      selectedDate: null, timeZone: null, mobileView: true
    });
  });

  it("scopes older Calendar history to an explicitly requested mobile week and the device zone", async () => {
    const url = "https://dayframe.test/api/bootstrap?date=2026-12-03&calendarWeek=2026-10-25&calendarTz=Europe%2FLondon";
    const response = await GET(new Request(url, { headers: { "x-dayframe-bootstrap-scope": "mobile" } }));
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(mocks.getBootstrapData).toHaveBeenLastCalledWith(session, {
      selectedDate: "2026-12-03", mobileView: true, timeZone: null,
      calendarArchive: { week: "2026-10-19", timeZone: "Europe/London" }
    });
    await GET(new Request(url));
    expect(mocks.getBootstrapData).toHaveBeenLastCalledWith(session, { selectedDate: "2026-12-03", timeZone: null });
  });

  it("uses the web viewer's zone only when the browser sent the zone cookie (the iPhone never does)", async () => {
    await GET(new Request("https://dayframe.test/api/bootstrap?date=2026-10-12", {
      headers: { cookie: "dayframe_session=abc; dayframe_tz=Europe/London" }
    }));
    expect(mocks.getBootstrapData).toHaveBeenLastCalledWith(session, { selectedDate: "2026-10-12", timeZone: "Europe/London" });

    await GET(new Request("https://dayframe.test/api/bootstrap?date=2026-10-12", {
      headers: { authorization: "Bearer app-session" }
    }));
    expect(mocks.getBootstrapData).toHaveBeenLastCalledWith(session, { selectedDate: "2026-10-12", timeZone: null });

    // An unknown zone falls back to UTC rather than the server's own zone.
    await GET(new Request("https://dayframe.test/api/bootstrap", { headers: { cookie: "dayframe_tz=Mars/Base" } }));
    expect(mocks.getBootstrapData).toHaveBeenLastCalledWith(session, { selectedDate: null, timeZone: "UTC" });
  });
});
