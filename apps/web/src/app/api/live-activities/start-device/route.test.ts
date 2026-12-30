import { beforeEach, describe, expect, it, vi } from "vitest";

const session = {
  userId: "00000000-0000-4000-8000-000000000001",
  workspaceId: "00000000-0000-4000-8000-000000000010",
  authMode: "provider" as const,
  scopes: ["app:read", "app:write"]
};

const mocks = vi.hoisted(() => ({
  resolveRequestSession: vi.fn(),
  registerLiveActivityStartDevice: vi.fn()
}));

vi.mock("@/lib/ingest-auth", () => ({ resolveRequestSession: mocks.resolveRequestSession }));
vi.mock("@/lib/live-activity-start-devices", () => ({
  registerLiveActivityStartDevice: mocks.registerLiveActivityStartDevice
}));

const { POST } = await import("./route");

const post = (body: unknown, token = "app-session") => new Request("http://localhost/api/live-activities/start-device", {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body)
});

describe("/api/live-activities/start-device", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.resolveRequestSession.mockResolvedValue(session);
    mocks.registerLiveActivityStartDevice.mockResolvedValue(true);
  });

  it("binds a lowercased APNs token to the calling app session", async () => {
    const response = await POST(post({ token: "AB".repeat(32), environment: "production" }));
    expect(response.status).toBe(204);
    expect(mocks.resolveRequestSession).toHaveBeenCalledWith(expect.any(Request), { requiredScopes: ["app:write"] });
    expect(mocks.registerLiveActivityStartDevice).toHaveBeenCalledWith(session, "app-session",
      { token: "ab".repeat(32), environment: "production" });
  });

  it("refuses a malformed token, an unknown environment, bad JSON and oversized bodies", async () => {
    expect((await POST(post({ token: "not-hex", environment: "production" }))).status).toBe(400);
    expect((await POST(post({ token: "a".repeat(64), environment: "staging" }))).status).toBe(400);
    expect((await POST(post("{"))).status).toBe(400);
    expect((await POST(post({ token: "a".repeat(64), environment: "production", pad: "x".repeat(3000) }))).status).toBe(413);
    expect(mocks.registerLiveActivityStartDevice).not.toHaveBeenCalled();
  });

  it("answers 401 when the app session is no longer live", async () => {
    mocks.registerLiveActivityStartDevice.mockResolvedValue(false);
    expect((await POST(post({ token: "a".repeat(64), environment: "development" }))).status).toBe(401);
  });
});
