import * as ExpoLinking from "expo-linking";
import { enqueueEvent } from "./api";
import { currentMobileAccountEpoch } from "./mobileAccount";
import { requestShortcutStop, SHORTCUT_STOP_COALESCE_MS } from "./shortcutStopRequests";
import { OPTIMISTIC_TIMER_ID_PREFIX } from "./timerPresentation";

type ShortcutQuery = Record<string, string | string[] | undefined>;

let linkStarts = 0;
/** `reportedBy`: which URL handlers have reported this link; `stopped`: a Stop link has followed it. */
let lastStart: { key: string; at: number; saved: Promise<unknown>; reportedBy: Set<string>; stopped: boolean } | null = null;
let queuedStartIds: string[] = [];

/** Blocks started by a link since this was last asked: the Dashboard shows them without waiting for a reload. */
export function takeQueuedLinkStarts() {
  const ids = queuedStartIds;
  queuedStartIds = [];
  return ids;
}

export async function handleDayframeUrl(url: string) {
  const parsed = ExpoLinking.parse(url);
  const action = normalizeAction(parsed);
  return enqueueShortcutAction(action, parsed.queryParams ?? {}, { url });
}

export async function enqueueShortcutAction(
  action: string | undefined,
  query: ShortcutQuery,
  rawPayload: Record<string, unknown> = {}
) {
  const categoryId = firstString(query.categoryId);
  const categoryName = firstString(query.categoryName) ?? firstString(query.category);
  const description = firstString(query.description);
  const workspaceName = firstString(query.workspaceName) ?? firstString(query.workspace);

  if (action === "action/start") {
    const now = Date.now();
    // Both URL handlers report the same link, as with a Stop.
    const key = JSON.stringify([categoryId, categoryName, description, workspaceName]);
    const reporter = "url" in rawPayload ? "url" : "route";
    if (lastStart?.key === key && now - lastStart.at < SHORTCUT_STOP_COALESCE_MS &&
      // After a Stop, the same link from the same handler is a new Start.
      !(lastStart.stopped && lastStart.reportedBy.has(reporter))) {
      lastStart.reportedBy.add(reporter);
      return lastStart.saved;
    }
    const occurredAt = new Date(now);
    const localId = `${OPTIMISTIC_TIMER_ID_PREFIX}${now}:link${++linkStarts}`;
    // A Start like the app's own, so the block shows and can be stopped before it reaches the server.
    const saved = enqueueEvent({
      localId,
      source: "shortcut",
      type: "timer_start",
      occurredAt,
      categoryId,
      description,
      rawPayload: {
        ...rawPayload,
        startedAt: occurredAt.toISOString(),
        ...(categoryName ? { categoryName } : {}),
        ...(workspaceName ? { workspaceName } : {})
      }
    }).then((queue) => {
      queuedStartIds.push(localId);
      return queue;
    });
    const start = { key, at: now, saved, reportedBy: new Set([reporter]), stopped: false };
    lastStart = start;
    saved.catch(() => { if (lastStart === start) lastStart = null; });
    return saved;
  }

  if (action === "action/stop") {
    // The link names no entry, and an untargeted Stop is never replayed: the Dashboard stops the block it
    // shows as running, through its targeted Stop outbox (`shortcutStopRequests.ts`).
    const requestedAt = Date.now();
    const accountEpoch = currentMobileAccountEpoch();
    if (lastStart) lastStart.stopped = true;
    // A Start opened just before it is saved first, so it is there to stop.
    await lastStart?.saved.catch(() => undefined);
    requestShortcutStop(requestedAt, accountEpoch);
    return null;
  }

  return null;
}

function normalizeAction(parsed: ReturnType<typeof ExpoLinking.parse>) {
  const host = (parsed as { hostname?: unknown }).hostname;
  const pathValue = parsed.path;
  const path = Array.isArray(pathValue) ? pathValue.join("/") : pathValue;

  return [typeof host === "string" ? host : undefined, path]
    .filter((part): part is string => Boolean(part))
    .join("/");
}

function firstString(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}
