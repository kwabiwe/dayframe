import { after } from "next/server";
import type { RequestSession } from "./session";
import {
  notifyLiveActivitiesBestEffort,
  retryLiveActivityDeliveryBestEffort
} from "./live-activity-push";
import { startLiveActivitiesBestEffort } from "./live-activity-start-devices";
import { notifyWatchSyncDevicesBestEffort } from "./watch-sync-devices";

/**
 * Registers Live Activity work with Next's request lifecycle without extending
 * the authoritative timer response. The durable outbox is populated before
 * delivery is attempted by notifyLiveActivitiesBestEffort.
 *
 * `startOnDevices`: the block may have started where no iPhone app can show it itself (the web, or a
 * Watch Start through a backgrounded iPhone), so its iPhones are asked to start the Live Activity.
 */
export function scheduleLiveActivityNotification(
  session: RequestSession,
  { startOnDevices = false }: { startOnDevices?: boolean } = {}
) {
  schedulePostResponse("mutation", async () => {
    // The same timer change also reaches a paired Apple Watch through the owner's iPhone.
    await Promise.all([
      notifyLiveActivitiesBestEffort(session),
      notifyWatchSyncDevicesBestEffort(session),
      ...(startOnDevices ? [startLiveActivitiesBestEffort(session)] : [])
    ]);
  });
}

/** Rebuilds desired state and reconciles delivery outside a bootstrap response. */
export function scheduleLiveActivityRetry(session: RequestSession) {
  schedulePostResponse("reconciliation", async () => {
    await retryLiveActivityDeliveryBestEffort(session);
  });
}

function schedulePostResponse(
  source: "mutation" | "reconciliation",
  task: () => Promise<void>
) {
  try {
    after(async () => {
      try {
        await task();
      } catch (error) {
        // Best-effort helpers already contain their own logging. Keep this
        // outer guard so a future implementation cannot create an unhandled
        // rejection after the authoritative response has completed.
        logUnexpectedPostResponseFailure(source, error);
      }
    });
  } catch (error) {
    // A scheduling failure must never change an already committed timer
    // result. A later bootstrap task and the platform cron reconstruct desired
    // state from authoritative timers, including when no outbox row exists.
    logUnexpectedPostResponseFailure(source, error);
  }
}

function logUnexpectedPostResponseFailure(source: "mutation" | "reconciliation", error: unknown) {
  console.error("Dayframe Live Activity post-response task failed", {
    source,
    name: error instanceof Error ? error.name : "UnknownError"
  });
}
