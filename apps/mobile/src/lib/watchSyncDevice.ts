import { NativeModules } from "react-native";
import { DAYFRAME_API_BASE } from "./config";
import type { MobileAccountOwner } from "./mobileAccount";
import { mobileJsonRequest, StaleMobileSessionResponseError } from "./mobile-network";
import { isAuthenticatedSessionSnapshotCurrent, readOwnedAuthenticatedSessionSnapshot } from "./secure-session";

/**
 * Registers this iPhone's APNs token for silent timer pushes. A silent push needs no notification
 * permission. The time zone lets a push carry today's total for the Watch.
 */
export async function registerWatchSyncDevice(owner: MobileAccountOwner) {
  const environment = await NativeModules.DayframeLiveActivityModule?.apnsEnvironment?.();
  if (environment !== "development" && environment !== "production") return "unavailable";
  const { getDevicePushTokenAsync } = await import("expo-notifications");
  const token = await getDevicePushTokenAsync();
  if (token.type !== "ios" || typeof token.data !== "string") return "unavailable";
  return postDevice(owner, "/api/watch-sync/device", { token: token.data, environment, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
}

/**
 * Registers this iPhone's push-to-start token, so a block started on the web shows its Live Activity
 * without opening the app. "unavailable" until iOS has issued a token (or before iOS 17.2).
 */
export async function registerLiveActivityStartDevice(owner: MobileAccountOwner) {
  const native = NativeModules.DayframeLiveActivityModule;
  const [environment, token] = await Promise.all([native?.apnsEnvironment?.(), native?.startToken?.()]);
  if (environment !== "development" && environment !== "production") return "unavailable";
  if (typeof token !== "string" || !token) return "unavailable";
  return postDevice(owner, "/api/live-activities/start-device", { token, environment });
}

/** The server binds the token to this app session, so logout ends the pushes. */
async function postDevice(owner: MobileAccountOwner, path: string, device: Record<string, string | undefined>) {
  const session = await readOwnedAuthenticatedSessionSnapshot(owner);
  if (session.status !== "authenticated") throw new StaleMobileSessionResponseError();
  const { response } = await mobileJsonRequest(`${DAYFRAME_API_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${session.snapshot.token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(device)
  }, {
    timeoutMilliseconds: 8_000,
    timeoutMessage: "tocblocs couldn’t register for timer updates.",
    isCurrent: () => isAuthenticatedSessionSnapshotCurrent(session.snapshot)
  });
  return response.ok ? "registered" : "unavailable";
}
