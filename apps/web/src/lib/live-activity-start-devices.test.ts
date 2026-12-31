import { afterEach, describe, expect, it, vi } from "vitest";
import { liveActivityStartBody } from "./live-activity-push";

const entry = {
  id: "11111111-1111-4111-8111-111111111111", description: "Quarterly plan", categoryName: "Work",
  categoryColor: "violet", startedAt: "2026-12-30T09:00:00.000Z"
};

const owner = { userId: "33333333-3333-4333-8333-333333333333", workspaceId: "22222222-2222-4222-8222-222222222222" };

describe("the push that starts a Live Activity", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("carries everything ActivityKit needs, silently, with Stop hidden until the iPhone registers", () => {
    const now = Date.parse("2026-12-30T09:00:05.000Z");
    const body = liveActivityStartBody(entry, owner, now);
    const { aps } = JSON.parse(body);
    expect(aps).toMatchObject({
      timestamp: now / 1000, event: "start", "attributes-type": "DayframeTimerAttributes", "input-push-token": 1,
      attributes: { entryId: entry.id, apiBase: "https://dayframe-web.vercel.app",
        ownerId: `${owner.userId}:${owner.workspaceId}` },
      alert: { title: "Block started", body: "Quarterly plan" }
    });
    expect(aps.alert.sound).toBeUndefined();
    expect(aps.sound).toBeUndefined();
    expect(aps.attributes.id).toMatch(new RegExp(`^push:${now}:`));
    expect(aps["content-state"]).toMatchObject({ title: "Quarterly plan", isRunning: true, canStop: false,
      startedAt: Date.parse("2026-12-30T09:00:00.000Z") / 1000 - 978_307_200 });
  });

  it("stays under APNs' 4 KB limit and points a Preview at Staging", () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    const body = liveActivityStartBody({ ...entry, description: "🏃".repeat(2000) }, owner);
    expect(Buffer.byteLength(body)).toBeLessThan(4096);
    expect(JSON.parse(body).aps.attributes.apiBase).toBe("https://dayframe-staging.vercel.app");
  });
});
