import { parseCalendarPlaceLogSnapshot, type CalendarPlaceLogSnapshot } from "./calendarReviewLog";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { TimelineCorrectionRequestSchema, type TimelineCorrectionRequest } from "@dayframe/shared";
import { DAYFRAME_API_BASE } from "./config";
import { DAYFRAME_BACKEND_ID } from "./backendIdentity";
import {
  MobileRequestTimeoutError,
  StaleMobileSessionResponseError,
  isMobileTransportFailure,
  mobileResponseWithTimeout
} from "./mobile-network";
import { isAuthenticatedSessionSnapshotCurrent, readOwnedAuthenticatedSessionSnapshot } from "./secure-session";
import { mobileAccountKey, mobileAccountOwnersEqual, readActiveMobileAccount, type MobileAccountOwner } from "./mobileAccount";
import {
  clearAnswersAfterCorrectionsForOwner,
  noteTimelineCorrectionAcknowledged,
  noteTimelineCorrectionRefused
} from "./reviewAnswersAfterCorrections";

/**
 * The iPhone's queue of location timeline corrections (location v4 step 12): what the person set in a place,
 * trip or leg sheet, kept on the phone until `POST /api/timeline/corrections` has it. Owner-scoped like the
 * time-entry outbox; each correction carries its own `clientCorrectionId`, so a resend after a lost reply is
 * answered with the correction already made (#597). Sent in order, foreground-owned, in the same passes as
 * Review's changes; a refusal (the item changed or is in a block) is kept for the List to say why, then
 * dropped. Holds item ids, place ids, times and modes, never coordinates.
 */

const TIMELINE_CORRECTION_OUTBOX_KEY = "dayframe.timelineCorrectionOutbox.v1";
const TIMELINE_CORRECTION_UNREADABLE_KEY = `${TIMELINE_CORRECTION_OUTBOX_KEY}.unreadable`;
const PERMANENT_STATUS_CODES = new Set([400, 404, 409, 413, 422]);
const RETRY_BACKOFF_SECONDS = [5, 15, 30, 120, 300, 900];
export const MOBILE_TIMELINE_CORRECTION_TIMEOUT_MS = 8_000;

type PlaceLogReceipt = {
  backendId: string;
  acknowledgedAt: number;
  loggedPlaceEntryIds?: string[];
  resolvedReviewItemIds?: string[];
};

export type PendingTimelineCorrection = MobileAccountOwner & {
  clientCorrectionId: string;
  request: TimelineCorrectionRequest & { clientCorrectionId: string };
  /** What the List shows until the server has it (never sent): the chosen place's name and role. */
  preview?: TimelineCorrectionPreview;
  /** Confirmed Log activity stays readable through relaunch without returning to the send queue. */
  placeLogReceipt?: PlaceLogReceipt;
  createdAt: string;
  attemptCount: number;
  nextAttemptAt?: string;
  lastError?: string;
  lastStatusCode?: number;
  /** "permanent": refused; the List says why once, then it is dropped. */
  failureKind?: "retryable" | "permanent";
};

export type TimelineCorrectionPreview = { name: string | null; role?: string | null; refreshBlocks?: boolean; placeLog?: CalendarPlaceLogSnapshot };

export type TimelineCorrectionSyncResult = {
  deliveredCount: number;
  /** Corrections still to send (not refused). */
  waitingCount: number;
  /** Refused during this pass. */
  refused: PendingTimelineCorrection[];
  reason: "drained" | "retry_wait" | "retryable_failure" | "authentication_required" | "session_changed" | "background";
};

/**
 * A correction the server has, kept a short while so the List keeps showing it until a timeline read after it lands.
 * `resolvedReviewItemIds`: the "?" the server resolved with it — a Logs as on a place with an open "?" resolves
 * them in the same transaction, as their own "Not now" (#609) — so they leave the List at once.
 */
export type AcknowledgedTimelineCorrection = PendingTimelineCorrection & { acknowledgedAt: number; resolvedReviewItemIds?: string[]; loggedPlaceEntryIds?: string[]; restoredPlaceLog?: boolean };
const ACKNOWLEDGED_KEEP_MS = 5 * 60_000;
const PLACE_LOG_KEEP_MS = 8 * 86_400_000;
const MAX_PLACE_LOG_RECEIPTS = 128;
const correctionBackend = DAYFRAME_BACKEND_ID ?? DAYFRAME_API_BASE;
let acknowledged: AcknowledgedTimelineCorrection[] = [];
/** Goes up once at the end of each send pass that delivered something: the List reads its timeline again then. */
let refreshRevision = 0;

export function readTimelineCorrectionRefreshRevision() {
  return refreshRevision;
}

const listeners = new Set<() => void>();
const inFlightByOwner = new Map<string, Promise<TimelineCorrectionSyncResult>>();
let mutationTail: Promise<void> = Promise.resolve();

/** Serialises every read-modify-write of the stored queue. */
function withMutation<T>(work: () => Promise<T>): Promise<T> {
  const run = mutationTail.then(work, work);
  mutationTail = run.then(() => undefined, () => undefined);
  return run;
}

function notify() {
  for (const listener of listeners) listener();
}

export function subscribeTimelineCorrectionOutbox(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A random v4 UUID, the correction's id on every attempt. */
export function createTimelineCorrectionId(random = Math.random) {
  const bytes = Array.from({ length: 16 }, () => Math.floor(random() * 256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type Stored = { items: PendingTimelineCorrection[]; /** Records this version can't read (another version's): kept as they are. */ unknown: unknown[] };

async function readStore(): Promise<Stored> {
  const raw = await AsyncStorage.getItem(TIMELINE_CORRECTION_OUTBOX_KEY);
  if (!raw) return { items: [], unknown: [] };
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) {
    // Unreadable as a whole: set aside as it is in one slot (the latest), and the queue starts again; logout
    // removes it (Codex r1 and r2 on #598).
    await AsyncStorage.setItem(TIMELINE_CORRECTION_UNREADABLE_KEY, raw);
    await AsyncStorage.removeItem(TIMELINE_CORRECTION_OUTBOX_KEY);
    return { items: [], unknown: [] };
  }
  const items: PendingTimelineCorrection[] = [];
  const unknown: unknown[] = [];
  for (const record of parsed) {
    const item = parseStored(record);
    if (item) items.push(item);
    else unknown.push(record);
  }
  return { items, unknown };
}

async function readAll() {
  return (await readStore()).items;
}

/** Rewrites the queue from this version's records, keeping every record it can't read exactly as it was. */
async function updateAll(
  change: (items: PendingTimelineCorrection[]) => PendingTimelineCorrection[],
  keepUnknown: (record: unknown) => boolean = () => true
) {
  const stored = await readStore();
  await writeStore(stored, change(stored.items), keepUnknown);
}

async function writeStore(stored: Stored, items: PendingTimelineCorrection[], keepUnknown: (record: unknown) => boolean = () => true) {
  const next = [...items, ...stored.unknown.filter(keepUnknown)];
  if (next.length === 0) await AsyncStorage.removeItem(TIMELINE_CORRECTION_OUTBOX_KEY);
  else await AsyncStorage.setItem(TIMELINE_CORRECTION_OUTBOX_KEY, JSON.stringify(next));
}

function parseStored(value: unknown): PendingTimelineCorrection | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const request = TimelineCorrectionRequestSchema.safeParse(item.request);
  if (!request.success || !request.data.clientCorrectionId) return null;
  if (typeof item.userId !== "string" || typeof item.workspaceId !== "string") return null;
  if (item.clientCorrectionId !== request.data.clientCorrectionId) return null;
  if (typeof item.createdAt !== "string" || !Number.isFinite(Date.parse(item.createdAt))) return null;
  const placeLogReceipt = request.data.kind === "log_place" ? parsePlaceLogReceipt(item.placeLogReceipt) : null;
  return {
    userId: item.userId,
    workspaceId: item.workspaceId,
    clientCorrectionId: request.data.clientCorrectionId,
    request: { ...request.data, clientCorrectionId: request.data.clientCorrectionId },
    ...(parsePreview(item.preview) ? { preview: parsePreview(item.preview)! } : {}),
    ...(placeLogReceipt ? { placeLogReceipt } : {}),
    createdAt: item.createdAt,
    attemptCount: typeof item.attemptCount === "number" && item.attemptCount >= 0 ? item.attemptCount : 0,
    ...(typeof item.nextAttemptAt === "string" && Number.isFinite(Date.parse(item.nextAttemptAt)) ? { nextAttemptAt: item.nextAttemptAt } : {}),
    ...(typeof item.lastError === "string" ? { lastError: item.lastError } : {}),
    ...(typeof item.lastStatusCode === "number" ? { lastStatusCode: item.lastStatusCode } : {}),
    ...(item.failureKind === "retryable" || item.failureKind === "permanent" ? { failureKind: item.failureKind } : {})
  };
}

function stringIds(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : undefined;
}

function parsePlaceLogReceipt(value: unknown): PlaceLogReceipt | null {
  if (!value || typeof value !== "object") return null;
  const receipt = value as Partial<PlaceLogReceipt>;
  if (typeof receipt.backendId !== "string" || typeof receipt.acknowledgedAt !== "number"
    || !Number.isFinite(receipt.acknowledgedAt)) return null;
  return { backendId: receipt.backendId, acknowledgedAt: receipt.acknowledgedAt,
    loggedPlaceEntryIds: stringIds(receipt.loggedPlaceEntryIds), resolvedReviewItemIds: stringIds(receipt.resolvedReviewItemIds) };
}

function parsePreview(value: unknown): TimelineCorrectionPreview | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (item.name !== null && typeof item.name !== "string") return null;
  const placeLog = parseCalendarPlaceLogSnapshot(item.placeLog);
  return { name: item.name as string | null, ...(typeof item.role === "string" ? { role: item.role } : {}),
    ...(item.refreshBlocks === true ? { refreshBlocks: true } : {}), ...(placeLog ? { placeLog } : {}) };
}

/** Keeps a correction on the phone (it shows at once) and returns it; send with `synchroniseTimelineCorrections`. */
export async function enqueueTimelineCorrection(
  owner: MobileAccountOwner,
  request: TimelineCorrectionRequest,
  options: { now?: Date; createId?: () => string; preview?: TimelineCorrectionPreview } = {}
) {
  const clientCorrectionId = request.clientCorrectionId ?? (options.createId ?? createTimelineCorrectionId)();
  const parsed = TimelineCorrectionRequestSchema.parse({ ...request, clientCorrectionId });
  const item: PendingTimelineCorrection = {
    userId: owner.userId,
    workspaceId: owner.workspaceId,
    clientCorrectionId,
    request: { ...parsed, clientCorrectionId },
    ...(options.preview ? { preview: options.preview } : {}),
    createdAt: (options.now ?? new Date()).toISOString(),
    attemptCount: 0
  };
  await withMutation(() => updateAll((items) => [...items, item]));
  notify();
  return item;
}

/**
 * Several corrections from one Done, kept together or not at all: a failed write keeps none, so trying again
 * never queues one twice (step 12, Codex r1 on #602).
 */
export async function enqueueTimelineCorrections(
  owner: MobileAccountOwner,
  corrections: ReadonlyArray<{ request: TimelineCorrectionRequest; preview?: TimelineCorrectionPreview }>,
  options: { now?: Date; createId?: () => string } = {}
) {
  const createdAt = (options.now ?? new Date()).toISOString();
  const items = corrections.map(({ request, preview }): PendingTimelineCorrection => {
    const clientCorrectionId = request.clientCorrectionId ?? (options.createId ?? createTimelineCorrectionId)();
    const parsed = TimelineCorrectionRequestSchema.parse({ ...request, clientCorrectionId });
    return {
      userId: owner.userId,
      workspaceId: owner.workspaceId,
      clientCorrectionId,
      request: { ...parsed, clientCorrectionId },
      ...(preview ? { preview } : {}),
      createdAt,
      attemptCount: 0
    };
  });
  if (!items.length) return items;
  const kept: PendingTimelineCorrection[] = [];
  await withMutation(() => updateAll((current) => {
    for (const item of items) {
      const request = item.request;
      const previous = request.kind === "save_visit_place" ? current.filter((candidate) => (
        candidate.workspaceId === owner.workspaceId && candidate.userId === owner.userId
        && candidate.request.subject === "place" && candidate.request.itemId === request.itemId
        && candidate.failureKind !== "permanent"
      )).at(-1) : undefined;
      if (request.kind === "save_visit_place" && previous?.request.kind === "save_visit_place"
        && previous.request.visitStartedAt === request.visitStartedAt && previous.request.name === request.name) {
        kept.push(previous);
      } else {
        current.push(item);
        kept.push(item);
      }
    }
    return current;
  }));
  notify();
  return kept;
}

/** This owner's corrections, oldest first, refused ones included. */
export async function readPendingTimelineCorrections(owner: MobileAccountOwner) {
  // In the mutation chain: a read may set an unreadable queue aside, which must not race a write.
  const items = (await withMutation(readAll)).filter((item) => mobileAccountOwnersEqual(item, owner));
  const persisted = new Map(items.flatMap((item) => item.placeLogReceipt?.backendId === correctionBackend
    ? [[item.clientCorrectionId, { ...item, ...item.placeLogReceipt }] as const] : []));
  const observed = new Map(acknowledged.filter((item) => !item.placeLogReceipt
    || !mobileAccountOwnersEqual(item, owner) || persisted.has(item.clientCorrectionId))
    .map((item) => [item.clientCorrectionId, item]));
  for (const [id, item] of persisted) {
    const memory = observed.get(id);
    observed.set(id, { ...item, restoredPlaceLog: memory?.restoredPlaceLog ?? !memory });
  }
  acknowledged = [...observed.values()];
  return items.filter((item) => !item.placeLogReceipt);
}

/** Corrections with a newer read pending. Completed place logs survive cold launch in the same bounded store. */
export function readAcknowledgedTimelineCorrections(owner: MobileAccountOwner, nowMs = Date.now()) {
  acknowledged = acknowledged.filter((item) => nowMs - item.acknowledgedAt < (item.placeLogReceipt ? PLACE_LOG_KEEP_MS : ACKNOWLEDGED_KEEP_MS));
  return acknowledged.filter((item) => mobileAccountOwnersEqual(item, owner));
}

async function retainPlaceLogReceipt(owner: MobileAccountOwner, item: AcknowledgedTimelineCorrection, stillCurrent: () => Promise<boolean>) {
  const receipt: PlaceLogReceipt = { backendId: correctionBackend, acknowledgedAt: item.acknowledgedAt,
    loggedPlaceEntryIds: item.loggedPlaceEntryIds, resolvedReviewItemIds: item.resolvedReviewItemIds };
  const committed = await withMutation(async () => {
    const stored = await readStore();
    if (!await stillCurrent() || !stored.items.some((candidate) =>
      candidate.clientCorrectionId === item.clientCorrectionId && mobileAccountOwnersEqual(candidate, owner))) return false;
    const prior = stored.items.filter((candidate) => candidate.clientCorrectionId !== item.clientCorrectionId
      && mobileAccountOwnersEqual(candidate, owner) && candidate.placeLogReceipt?.backendId === correctionBackend);
    const retained = new Set(prior.filter((candidate) => item.acknowledgedAt - candidate.placeLogReceipt!.acknowledgedAt < PLACE_LOG_KEEP_MS)
      .slice(-(MAX_PLACE_LOG_RECEIPTS - 1)).map((candidate) => candidate.clientCorrectionId));
    const older = new Set(prior.filter((candidate) => !retained.has(candidate.clientCorrectionId)).map((candidate) => candidate.clientCorrectionId));
    const next = stored.items.filter((candidate) => candidate.clientCorrectionId !== item.clientCorrectionId && !older.has(candidate.clientCorrectionId));
    await writeStore(stored, [...next, { ...item, placeLogReceipt: receipt }]);
    return true;
  });
  return committed ? { ...item, placeLogReceipt: receipt } : null;
}

/** Once the exact place block is visible, its old receipt must never be projected again. */
export async function retirePlaceLogReceipts(owner: MobileAccountOwner, clientCorrectionIds: readonly string[]) {
  if (!clientCorrectionIds.length) return;
  const ids = new Set(clientCorrectionIds);
  const matches = (item: PendingTimelineCorrection) => mobileAccountOwnersEqual(item, owner)
    && item.placeLogReceipt?.backendId === correctionBackend && ids.has(item.clientCorrectionId);
  await withMutation(() => updateAll((items) => items.filter((item) => !matches(item))));
  acknowledged = acknowledged.filter((item) => !matches(item));
  notify();
}

async function removeQuietly(clientCorrectionIds: readonly string[]) {
  if (clientCorrectionIds.length === 0) return;
  const ids = new Set(clientCorrectionIds);
  await withMutation(() => updateAll((items) => items.filter((item) => !ids.has(item.clientCorrectionId))));
}

/** Drops corrections (a refusal the List has shown, or Discard). */
export async function removeTimelineCorrections(clientCorrectionIds: readonly string[]) {
  if (clientCorrectionIds.length === 0) return;
  await removeQuietly(clientCorrectionIds);
  notify();
}

/** Logout or account switch: this owner's corrections leave with the account (others' were never sent). */
export async function clearTimelineCorrectionsForOwner(owner: MobileAccountOwner) {
  // Its records this version can't read leave too, when they say whose they are; others' stay (Codex r2 on #598).
  const theirs = (record: unknown) => {
    const item = record as { userId?: unknown; workspaceId?: unknown } | null;
    return !(item && item.userId === owner.userId && item.workspaceId === owner.workspaceId);
  };
  await withMutation(async () => {
    await updateAll((items) => items.filter((item) => !mobileAccountOwnersEqual(item, owner)), theirs);
    await AsyncStorage.removeItem(TIMELINE_CORRECTION_UNREADABLE_KEY);
  });
  acknowledged = acknowledged.filter((item) => !mobileAccountOwnersEqual(item, owner));
  // Answers waiting for its corrections leave with them (Codex r2 on #610).
  try {
    await clearAnswersAfterCorrectionsForOwner(owner);
  } finally {
    notify();
  }
}

export async function getTimelineCorrectionDiagnostics(owner: MobileAccountOwner) {
  const items = await readPendingTimelineCorrections(owner);
  const waiting = items.filter((item) => item.failureKind !== "permanent");
  // Sent in order: only the first one waiting decides when the queue can move (Codex r1 on #598).
  const nextRetryAt = waiting[0]?.nextAttemptAt ?? null;
  return {
    pendingCount: waiting.length,
    refusedCount: items.length - waiting.length,
    nextRetryAt,
    lastError: waiting.find((item) => item.lastError)?.lastError ?? null
  };
}

/** Sends this owner's corrections in order, one pass at a time per owner. */
export function synchroniseTimelineCorrections(input: DrainInput) {
  const key = mobileAccountKey(input.owner);
  const existing = inFlightByOwner.get(key);
  if (existing) return existing;
  const pass = runDrain(input).finally(() => {
    if (inFlightByOwner.get(key) === pass) inFlightByOwner.delete(key);
  });
  inFlightByOwner.set(key, pass);
  return pass;
}

type DrainInput = {
  owner: MobileAccountOwner;
  force?: boolean;
  now?: Date;
  signal?: AbortSignal;
  /** Checked before each send: corrections are foreground-owned, so a pass stops when the app leaves. */
  isForeground?: () => boolean;
};

async function runDrain(input: DrainInput): Promise<TimelineCorrectionSyncResult> {
  let deliveredCount = 0;
  const refused: PendingTimelineCorrection[] = [];
  const finish = async (reason: TimelineCorrectionSyncResult["reason"]) => {
    const waitingCount = (await readPendingTimelineCorrections(input.owner)).filter((item) => item.failureKind !== "permanent").length;
    if (deliveredCount > 0) refreshRevision += 1;
    if (deliveredCount > 0 || refused.length > 0) notify();
    return { deliveredCount, waitingCount, refused, reason };
  };
  while (true) {
    if (!mobileAccountOwnersEqual(await readActiveMobileAccount(), input.owner)) return finish("session_changed");
    if (input.signal?.aborted) return finish("retryable_failure");
    if (input.isForeground && !input.isForeground()) return finish("background");
    const next = (await readPendingTimelineCorrections(input.owner)).find((item) => item.failureKind !== "permanent");
    if (!next) return finish("drained");
    const now = input.now ?? new Date();
    if (!input.force && next.nextAttemptAt && Date.parse(next.nextAttemptAt) > now.getTime()) return finish("retry_wait");
    const session = await readOwnedAuthenticatedSessionSnapshot(input.owner);
    if (session.status !== "authenticated") {
      return finish(session.status === "signed_out" ? "authentication_required" : "session_changed");
    }
    // Checked again right before sending: the app may have left while the queue and session were read.
    if (input.isForeground && !input.isForeground()) return finish("background");
    const attemptedAt = new Date().toISOString();
    const stillCurrent = async () => isAuthenticatedSessionSnapshotCurrent(session.snapshot) &&
      mobileAccountOwnersEqual(await readActiveMobileAccount(), input.owner);
    // The reply is read under the same deadline: one that stalls half-way is retried, never waited for.
    let reply: { response: Response; receipt?: Awaited<ReturnType<typeof readReceipt>>; message?: string };
    try {
      reply = await mobileResponseWithTimeout(`${DAYFRAME_API_BASE}/api/timeline/corrections`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.snapshot.token}` },
        body: JSON.stringify(next.request),
        signal: input.signal
      }, {
        timeoutMilliseconds: MOBILE_TIMELINE_CORRECTION_TIMEOUT_MS,
        timeoutMessage: "This change is saved on your iPhone and will retry automatically."
      }, async (response) => {
        if (response.ok) return { response, receipt: await readReceipt(response) };
        if (response.status === 401 || response.status === 403) return { response };
        return { response, message: await responseMessage(response) };
      });
    } catch (error) {
      // An answer for a session that has since changed: not this correction's fault (Codex r1 on #598).
      if (error instanceof StaleMobileSessionResponseError || !await stillCurrent()) return finish("session_changed");
      const retryable = input.signal?.aborted || error instanceof MobileRequestTimeoutError || isMobileTransportFailure(error);
      const kept = await recordFailure(next.clientCorrectionId, attemptedAt, !retryable,
        error instanceof Error ? error.message : "Network request failed.", stillCurrent);
      if (kept === "session_changed") return finish("session_changed");
      if (retryable) return finish("retryable_failure");
      if (kept) refused.push(await noteRefused(input.owner, kept));
      continue;
    }
    const { response, receipt } = reply;
    if (response.status === 401 || response.status === 403) return finish("authentication_required");
    if (!await stillCurrent()) return finish("session_changed");
    if (receipt) {
      const { resolvedReviewItemIds, loggedPlaceEntryIds, placeId } = receipt;
      let request = next.request;
      if (request.kind === "save_visit_place") {
        const applied = TimelineCorrectionRequestSchema.safeParse({
          kind: "place", subject: "place", itemId: request.itemId, visitStartedAt: request.visitStartedAt,
          clientCorrectionId: next.clientCorrectionId, placeId, learnedPlaceId: null
        });
        if (!placeId || !applied.success) {
          const kept = await recordFailure(next.clientCorrectionId, attemptedAt, false,
            "Couldn't confirm the saved place. This change will retry.", stillCurrent);
          return finish(kept === "session_changed" ? "session_changed" : "retryable_failure");
        }
        request = { ...applied.data, clientCorrectionId: next.clientCorrectionId };
      }
      try {
        // An answer waiting for this correction learns it is acknowledged before the queue lets go of it, so an
        // id that has left the queue unmarked was refused or discarded (Codex r2 on #610).
        await noteTimelineCorrectionAcknowledged(input.owner, next.clientCorrectionId);
      } catch {
        // Not marked: kept, and sent again later; its id answers it (#597).
        return finish("retryable_failure");
      }
      let saved: AcknowledgedTimelineCorrection = {
        ...next, request, acknowledgedAt: Date.now(), ...(resolvedReviewItemIds.length ? { resolvedReviewItemIds } : {}),
        ...(loggedPlaceEntryIds ? { loggedPlaceEntryIds } : {})
      };
      try {
        if (request.kind === "log_place") {
          const retained = await retainPlaceLogReceipt(input.owner, saved, stillCurrent);
          if (!retained) return finish("session_changed");
          saved = retained;
        }
        acknowledged = [...acknowledged.filter((item) => item.clientCorrectionId !== next.clientCorrectionId), saved];
        deliveredCount += 1;
        if (request.kind !== "log_place") await removeQuietly([next.clientCorrectionId]);
      } catch {
        // The server already saved it. Keep the queued intent so the next pass can fetch the same receipt.
        return finish("retryable_failure");
      }
      // Published as soon as it settles, never after the rest of the pass (Codex r1 on #617): a Logs as's blocks
      // (the day read it starts) and the "?" it resolved, an outing's trips' too, never wait for a later request.
      // The timeline is still read again once per pass, at its end (the refresh revision).
      notify();
      continue;
    }
    const message = reply.message ?? `The change wasn't saved (${response.status}).`;
    // A rollback can temporarily put the old request schema behind a previously compatible bootstrap.
    const oldServer = next.request.kind === "save_visit_place" && response.status === 400 && message === "Invalid request.";
    const permanent = !oldServer && PERMANENT_STATUS_CODES.has(response.status);
    // The account may have changed while the reply was read or the queue written: then this correction is not
    // touched (Codex r2 and r3 on #598).
    const kept = await recordFailure(next.clientCorrectionId, attemptedAt, permanent, message, stillCurrent, response.status);
    if (kept === "session_changed") return finish("session_changed");
    if (!permanent) return finish("retryable_failure");
    if (kept) refused.push(await noteRefused(input.owner, kept));
  }
}

/** An answer waiting for a refused correction is dropped (best effort: an unmarked one finds it refused anyway). */
async function noteRefused(owner: MobileAccountOwner, item: PendingTimelineCorrection) {
  await noteTimelineCorrectionRefused(owner, item.clientCorrectionId).catch(() => undefined);
  return item;
}

/** The review items the server resolved with this correction (#609), when its reply says so. */
async function readReceipt(response: Response) {
  try {
    const body = await response.json() as { resolvedReviewItemIds?: unknown; logged?: { resolvedReviewItemIds?: unknown; placeEntryIds?: unknown };
      correction?: { kind?: unknown; target?: { placeId?: unknown } } };
    const ids = body?.resolvedReviewItemIds ?? body?.logged?.resolvedReviewItemIds;
    const placeId = body?.correction?.kind === "place" && typeof body.correction.target?.placeId === "string"
      ? body.correction.target.placeId : null;
    const entries = body?.logged?.placeEntryIds;
    return { resolvedReviewItemIds: stringIds(ids) ?? [], loggedPlaceEntryIds: stringIds(entries), placeId };
  } catch (error) {
    // Cut off half-way: sent again, and its id answers it with the same receipt.
    if (isMobileTransportFailure(error)) throw error;
    return { resolvedReviewItemIds: [], loggedPlaceEntryIds: undefined, placeId: null };
  }
}

/**
 * Records a failed send. `stillCurrent` is checked inside the write, after the queue is read: a correction is
 * never marked for an account that has just left (Codex r3 on #598). Null when it was not recorded.
 */
async function recordFailure(
  clientCorrectionId: string,
  attemptedAt: string,
  permanent: boolean,
  message: string,
  stillCurrent: () => Promise<boolean>,
  statusCode?: number
): Promise<PendingTimelineCorrection | "session_changed" | null> {
  let kept: PendingTimelineCorrection | null = null;
  let changed = false;
  await withMutation(async () => {
    const stored = await readStore();
    if (!await stillCurrent()) {
      changed = true;
      return;
    }
    await writeStore(stored, stored.items.map((item) => {
      if (item.clientCorrectionId !== clientCorrectionId) return item;
      const attemptCount = item.attemptCount + 1;
      kept = {
        ...item,
        attemptCount,
        lastError: message,
        ...(statusCode == null ? {} : { lastStatusCode: statusCode }),
        failureKind: permanent ? "permanent" : "retryable",
        ...(permanent ? {} : { nextAttemptAt: nextRetryAt(attemptedAt, attemptCount) })
      };
      return kept;
    }));
  });
  if (changed) return "session_changed";
  notify();
  return kept as PendingTimelineCorrection | null;
}

export function nextRetryAt(attemptedAt: string, attemptCount: number, random = Math.random) {
  const baseSeconds = RETRY_BACKOFF_SECONDS[Math.min(Math.max(attemptCount, 1), RETRY_BACKOFF_SECONDS.length) - 1];
  const jitter = 0.8 + Math.max(0, Math.min(random(), 1)) * 0.4;
  return new Date(Date.parse(attemptedAt) + Math.round(baseSeconds * jitter * 1000)).toISOString();
}

async function responseMessage(response: Response) {
  try {
    const body = await response.json() as { error?: unknown };
    return typeof body.error === "string" && body.error.trim() ? body.error : `The change wasn't saved (${response.status}).`;
  } catch (error) {
    if (isMobileTransportFailure(error)) throw error;
    return `The change wasn't saved (${response.status}).`;
  }
}

export function __resetTimelineCorrectionOutboxForTests() {
  acknowledged = [];
  refreshRevision = 0;
  listeners.clear();
  inFlightByOwner.clear();
  mutationTail = Promise.resolve();
}
