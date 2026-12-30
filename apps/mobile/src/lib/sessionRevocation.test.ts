import { beforeEach, expect, it, vi } from "vitest";

const keychain = vi.hoisted(() => new Map<string, string>());
const request = vi.hoisted(() => vi.fn());
vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => keychain.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void keychain.set(key, value),
  deleteItemAsync: async (key: string) => void keychain.delete(key)
}));
vi.mock("./config", () => ({ DAYFRAME_API_BASE: "https://dayframe.test" }));
vi.mock("./mobile-network", () => ({ mobileJsonRequest: request }));

import { __resetSessionRevocationsForTests, deliverSessionRevocations, recordSessionRevocation } from "./sessionRevocation";

beforeEach(() => { keychain.clear(); request.mockReset(); __resetSessionRevocationsForTests(); });

it("keeps every sign-out the server has not confirmed, however many", async () => {
  request.mockRejectedValueOnce(new Error("offline"));
  for (let index = 0; index < 20; index += 1) await recordSessionRevocation(`token-${index}`);
  await deliverSessionRevocations();
  request.mockResolvedValue({ response: { ok: true, status: 200 } });
  await deliverSessionRevocations();
  const sent = request.mock.calls.slice(1).map(([, init]) => (init as { headers: Record<string, string> }).headers.Authorization);
  expect(sent).toEqual(Array.from({ length: 20 }, (_, index) => `Bearer token-${index}`));
  expect(keychain.size).toBe(0);
});
