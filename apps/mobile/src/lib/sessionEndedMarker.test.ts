import { beforeEach, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({ getItem: vi.fn(), setItem: vi.fn(async () => undefined), removeItem: vi.fn(async () => undefined) }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: storage }));
vi.mock("../../modules/dayframe-location-visits", () => ({ stopMonitoring: vi.fn(async () => ({})) }));

const marker = await import("./sessionEndedMarker");

beforeEach(() => marker.resetSessionEndedForTesting());

it("a read that began before a sign-out never undoes it", async () => {
  let answer!: (value: string | null) => void;
  storage.getItem.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  const reading = marker.hasSessionEnded();
  await marker.markSessionEnded();
  answer(null);
  expect(await reading).toBe(true);
  expect(marker.isSessionEnding()).toBe(true);
});
