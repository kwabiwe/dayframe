import { NativeModules } from "react-native";
import { DAYFRAME_API_BASE } from "./config";
import type { MobileAccountOwner } from "./mobileAccount";
import { mobileJsonRequest, StaleMobileSessionResponseError } from "./mobile-network";
import { isAuthenticatedSessionSnapshotCurrent, readOwnedAuthenticatedSessionSnapshot } from "./secure-session";

/**
 * Registers this iPhone's APNs token for silent timer pushes. A silent push needs no notification
 * permission. The server binds the token to this app session, so logout ends the pushes.
 */
export async function registerWatchSyncDevice(owner: MobileAccountOwner) {
  const environment = await NativeModules.DayframeLiveActivityModule?.apnsEnvironment?.();
  if (environment !== "development" && environment !== "production") return "unavailable";
  const { getDevicePushTokenAsync } = await import("expo-notifications");
  const token = await getDevicePushTokenAsync();
  if (token.type !== "ios" || typeof token.data !== "string") return "unavailable";
  const session = await readOwnedAuthenticatedSessionSnapshot(owner);
  if (session.status !== "authenticated") throw new StaleMobileSessionResponseError();
  const { response } = await mobileJsonRequest(`${DAYFRAME_API_BASE}/api/watch-sync/device`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${session.snapshot.token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ token: token.data, environment })
  }, {
    timeoutMilliseconds: 8_000,
    timeoutMessage: "Dayframe couldn’t register for timer updates.",
    isCurrent: () => isAuthenticatedSessionSnapshotCurrent(session.snapshot)
  });
  return response.ok ? "registered" : "unavailable";
}
