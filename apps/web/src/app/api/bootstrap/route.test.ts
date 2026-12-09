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
  scheduleLiveActivityRetry: vi.fn()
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

const { GET } = await import("./route");

describe("/api/bootstrap", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.DAYFRAME_LOCATION_ROLLOUT_MODE = "v2_shadow";
    mocks.resolveRequestSession.mockResolvedValue(session);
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

  it.each([false, true])("keeps compact capture only without trip opt-in (%s)", async (logTripsAutomatically) => {
    vi.stubEnv("DAYFRAME_LOCATION_SAVED_PLACES_ONLY", "1");
    mocks.getBootstrapData.mockResolvedValueOnce({ user: { id: session.userId, logTripsAutomatically } });
    try {
      const response = await GET(new Request("https://dayframe.test/api/bootstrap"));
      expect(await response.json()).toMatchObject({ savedPlaceVisitsOnly: !logTripsAutomatically });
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
