import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ query: vi.fn(), createSession: vi.fn() }));
vi.mock("@/lib/db", () => ({ pool: { connect: async () => ({ query: mocks.query, release: vi.fn() }) } }));
vi.mock("./local", () => ({
  databaseNow: async () => new Date(),
  normalizeEmail: (s: string) => s.toLowerCase(),
  createSessionInTransaction: mocks.createSession,
  toAuthPayload: (token: string) => ({ token }),
}));
import { loginSocialAccount, socialProvider } from "./supabase";
const base = "https://example.invalid";
const exchange = { code: "short-lived", verifier: "a".repeat(64) };
const email = "invited@example.invalid";
const identity = { provider: "google", identity_data: { email, email_verified: true } };
const user = { id: "u", email, email_confirmed_at: "2026-01-01", identities: [identity] };
beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", base);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "public");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
it.each([
  [false, true],
  [true, false],
])("requires closed registration and enabled provider", async (disable_signup, google) => {
  vi.stubGlobal("fetch", async () => Response.json({ disable_signup, external: { google } }));
  await expect(socialProvider("google")).rejects.toMatchObject({ status: 503 });
});
it.each([
  null,
  { ...user, email_confirmed_at: null },
  { ...user, email: "other@example.invalid" },
  { ...user, identities: [] },
])("rejects unverified, mismatched or missing identities before accessing data", async (value) => {
  vi.stubGlobal("fetch", async () => Response.json({ user: value }));
  await expect(loginSocialAccount(base, "google", exchange, null)).rejects.toMatchObject({ status: 403 });
  expect(mocks.query).not.toHaveBeenCalled();
});
it("never creates a workspace for an unknown social identity", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ user }));
  mocks.query.mockResolvedValue({ rows: [] });
  await expect(loginSocialAccount(base, "google", exchange, null)).rejects.toMatchObject({ status: 403 });
  expect(mocks.query).toHaveBeenCalledWith(expect.stringMatching(/^select .*where id = \$1 and email = \$2/), [
    "u",
    email,
  ]);
  expect(mocks.createSession).not.toHaveBeenCalled();
});
it.each(["apple", "google"] as const)("uses the existing account and app session for %s", async (provider) => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ user: { ...user, identities: [{ ...identity, provider }] } }),
  );
  mocks.query.mockResolvedValueOnce({ rows: [user] }).mockResolvedValueOnce({ rows: [{ id: "w" }] });
  mocks.createSession.mockResolvedValue({ token: "app-session" });
  await expect(loginSocialAccount(base, provider, exchange, null)).resolves.toEqual({ token: "app-session" });
  expect(mocks.createSession).toHaveBeenCalledWith("u", "w", null, expect.any(Date));
});
