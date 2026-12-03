import { NativeModules } from "react-native";
import type { Notification } from "expo-notifications";
import { DAYFRAME_API_BASE } from "./config";
import type { MobileAccountOwner } from "./mobileAccount";
import { mobileJsonRequest, StaleMobileSessionResponseError } from "./mobile-network";
import { isAuthenticatedSessionSnapshotCurrent, readOwnedAuthenticatedSessionSnapshot } from "./secure-session";

export function forgottenTimerEntryId(notification: Notification) {
  const { trigger, content } = notification.request;
  // Expo exposes the outer APNs fields on the push trigger. The content data for a
  // remote notification is populated only from the optional APNs `body` object.
  const data = trigger && "type" in trigger && trigger.type === "push"
    ? trigger.payload ?? content.data
    : content.data;
  return data?.kind === "forgotten-timer" && typeof data.entryId === "string" ? data.entryId : null;
}

async function requestDevice(owner: MobileAccountOwner, method: "GET" | "POST" | "DELETE", body?: unknown) {
  const session = await readOwnedAuthenticatedSessionSnapshot(owner);
  if (session.status !== "authenticated") throw new StaleMobileSessionResponseError();
  return mobileJsonRequest(`${DAYFRAME_API_BASE}/api/timer-reminders/device`, {
    method,
    headers: {
      Authorization: `Bearer ${session.snapshot.token}`,
      "Content-Type": "application/json"
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  }, {
    timeoutMilliseconds: 8_000,
    timeoutMessage: "Dayframe couldn’t reach timer reminders. Try again.",
    isCurrent: () => isAuthenticatedSessionSnapshotCurrent(session.snapshot)
  });
}

export async function readForgottenTimerAlerts(owner: MobileAccountOwner) {
  const { response, body } = await requestDevice(owner, "GET");
  return response.ok && typeof body?.enabled === "boolean" ? body.enabled : null;
}

export async function setForgottenTimerAlerts(owner: MobileAccountOwner, enabled: boolean) {
  if (!enabled) return (await requestDevice(owner, "DELETE")).response.ok ? "saved" : "unavailable";
  const { readReviewNudgePermission, requestReviewNudgePermission } = await import("./reviewNudgeNative");
  const permission = await readReviewNudgePermission();
  if (permission === "denied" || (permission !== "granted" && await requestReviewNudgePermission() !== "granted")) {
    return "denied";
  }
  const environment = await NativeModules.DayframeLiveActivityModule?.apnsEnvironment?.();
  if (environment !== "development" && environment !== "production") return "unavailable";
  const { getDevicePushTokenAsync } = await import("expo-notifications");
  const token = await getDevicePushTokenAsync();
  if (token.type !== "ios" || typeof token.data !== "string") return "unavailable";
  return (await requestDevice(owner, "POST", { token: token.data, environment })).response.ok
    ? "saved" : "unavailable";
}
