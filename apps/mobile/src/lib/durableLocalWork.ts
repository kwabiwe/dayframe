import {
  readQueue,
  readTimerEntryIdCorrelations,
  type MobileBootstrap
} from "./api";
import {
  projectDurableLocalWork,
  type DurableLocalWork
} from "./durableLocalProjection";
import { readPendingNativeEntryStops } from "./shortcuts";
import type { MobileAccountOwner } from "./mobileAccount";
import { readPendingTimeEntryCommands } from "./timeEntryOutbox";
import { OPTIMISTIC_TIMER_ID_PREFIX } from "./timerPresentation";
import { readTimerCacheAcknowledgements, type TimerCacheAcknowledgement } from "./timerCacheAcknowledgements";
import {
  pendingTimerStopsForOwner,
  readPendingTimerStops
} from "./timerStopOutbox";

export async function readDurableLocalWork(
  owner: MobileAccountOwner
): Promise<DurableLocalWork> {
  const [queued, nativeStops, timeEntryCommands, timerStops, correlations] = await Promise.all([
    readQueue(owner),
    // Lock Screen Stops not yet moved into the app's queue (Codex r1 on #578).
    readPendingNativeEntryStops(owner).catch(() => []),
    readPendingTimeEntryCommands(owner, { includeCompletedCopies: true, includeRunningSplitReceipts: true }),
    readPendingTimerStops().then((stops) => pendingTimerStopsForOwner(stops, owner)),
    readTimerEntryIdCorrelations(owner)
  ]);
  // Delivery writes the receipt before removing the command. Read receipts last so a concurrent
  // handover cannot leave the projection with neither copy.
  // Undefined when they can't be read: a temporary ID may then have a match this doesn't know.
  const timerAcknowledgements = await readTimerCacheAcknowledgements(owner).catch(() => undefined);
  addReceiptMatches(correlations, timerAcknowledgements ?? []);
  const queuedIds = new Set(queued.map((event) => event.localId));
  const activityEvents = [...queued, ...nativeStops.filter((event) => !queuedIds.has(event.localId))];
  return { owner, activityEvents, timeEntryCommands, timerStops, correlations, timerAcknowledgements };
}

/** A Start's receipt also says which block it became, so its temporary ID is known even when saving that match failed. */
function addReceiptMatches(correlations: Map<string, string>, receipts: readonly TimerCacheAcknowledgement[]) {
  for (const { commandId, effect } of receipts) {
    if (!commandId.startsWith(OPTIMISTIC_TIMER_ID_PREFIX) || correlations.has(commandId)) continue;
    if (effect.kind === "start") correlations.set(commandId, effect.block.id);
    if (effect.kind === "entry") correlations.set(commandId, effect.entry.id);
  }
}

/** The block each temporary ID of this account became, as far as this iPhone knows. Rejects when that can't be read. */
export async function readTimerIdMatches(owner: MobileAccountOwner) {
  const matches = await readTimerEntryIdCorrelations(owner);
  addReceiptMatches(matches, await readTimerCacheAcknowledgements(owner));
  return matches;
}

export async function projectBootstrapWithDurableLocalWork(
  serverBootstrap: MobileBootstrap
) {
  const owner = {
    userId: serverBootstrap.user.id,
    workspaceId: serverBootstrap.workspace.id
  };
  return projectDurableLocalWork(
    serverBootstrap,
    await readDurableLocalWork(owner)
  );
}

/**
 * This account's queued events that may be Lock Screen Stops, from the app's queue and the native one,
 * without the stores the Dashboard's Stop check does not use (Codex r3 on #578).
 */
export async function readQueuedAndNativeStops(owner: MobileAccountOwner) {
  const [queued, nativeStops] = await Promise.all([
    readQueue(owner),
    readPendingNativeEntryStops(owner).catch(() => [])
  ]);
  const queuedIds = new Set(queued.map((event) => event.localId));
  return [...queued, ...nativeStops.filter((event) => !queuedIds.has(event.localId))]
    .filter((event) => event.type === "timer_stop");
}

