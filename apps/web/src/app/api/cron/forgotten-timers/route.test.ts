import { afterEach, describe, expect, it, vi } from "vitest";
import { GET, HEAD } from "./route";

const send = vi.hoisted(() => vi.fn());
vi.mock("@/lib/forgotten-timer-devices", () => ({ sendDueForgottenTimerReminders: send }));

const entryId = "3f55f77b-dcfd-435e-87dc-d735e0519d4d";
const url = `https://dayframe.test/api/cron/forgotten-timers?entryId=${entryId}`;

function request(method: "GET" | "HEAD") {
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("DAYFRAME_FORGOTTEN_TIMER_CRON_SECRET", "fixture-secret");
  return new Request(url, { method, headers: { Authorization: "Bearer fixture-secret" } });
}

afterEach(() => {
  vi.unstubAllEnvs();
  send.mockReset();
});

describe("forgotten timer scheduler responses", () => {
  it("returns a failed HEAD status to the scheduler when delivery fails", async () => {
    send.mockResolvedValue({ delivered: 0, failed: 1 });
    const response = await HEAD(request("HEAD"));
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("");
    expect(send).toHaveBeenCalledWith(entryId);
  });

  it("keeps an idle HEAD successful and retains the GET delivery counts", async () => {
    send.mockResolvedValueOnce({ delivered: 0, failed: 0 });
    expect((await HEAD(request("HEAD"))).status).toBe(200);

    send.mockResolvedValueOnce({ delivered: 0, failed: 1 });
    const response = await GET(request("GET"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ delivered: 0, failed: 1 });
  });
});
