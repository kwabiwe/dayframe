import { NextResponse } from "next/server";
import { z, ZodError } from "zod";
import {
  createManualEntry,
  duplicateFinishedEntry,
  joinSplitEntries,
  ManualEntryAlreadySavedError,
  processActivityEvent,
  splitActiveEntry,
  splitFinishedEntry,
  splitRunningEntry,
  TimeEntryConflictError,
  TimeEntryNotFoundError,
  TimeEntryValidationError,
  TimerMutationBusyError,
  TimerReplacementWindowError,
  TimerStopBeforeStartError,
  TimerSwitchConflictError
} from "@/lib/event-service";
import { authErrorResponse } from "@/lib/api-errors";
import { resolveRequestSession } from "@/lib/ingest-auth";
import {
  ManualTimeEntryValidationError,
  validateManualTimeEntryWindow
} from "@/lib/manual-time-entry";
import { getTimeEntryById } from "@/lib/queries";
import { ExpectedUpdatedAtSchema, WEB_TIMER_SPLIT_OWNER_HEADER } from "@/lib/time-entry-details-precondition";
import { LIVE_ACTIVITY_START_HEADER, TagNameSchema, TIME_ENTRY_CLIENT_COMMAND_ID_HEADER, TimeEntryClientCommandIdSchema } from "@dayframe/shared";
import { scheduleLiveActivityNotification } from "@/lib/live-activity-post-response";

const WebStartScopeSchema = z.object({
  userId: z.uuid(),
  workspaceId: z.uuid(),
  activeEntryId: z.uuid().nullable()
});

export async function POST(request: Request) {
  let session: Awaited<ReturnType<typeof resolveRequestSession>> | null = null;
  let entryId: string | null = null;
  try {
    session = await resolveRequestSession(request);
    const body = await parseJsonBody(request);
    const modeResult = z.enum(["start", "start-command", "watch-start", "stop", "manual", "split", "split-running", "duplicate", "join", "copy-completed"]).safeParse(body.mode);
    if (!modeResult.success) {
      throw new BadRequestError("mode must be one of start, start-command, watch-start, stop, manual, split, split-running, duplicate, join, or copy-completed.");
    }
    const durableCopy = modeResult.data === "copy-completed";
    const mode = durableCopy ? z.enum(["split", "duplicate"]).parse(body.action) : modeResult.data;
    const splitOwner = request.headers.get(WEB_TIMER_SPLIT_OWNER_HEADER);
    if (splitOwner !== null && splitOwner !== `${session.userId}:${session.workspaceId}`) {
      return NextResponse.json({ error: "The account or workspace changed.", code: "timer_scope_changed" }, { status: 409 });
    }
    const eventSource = body.source === "mobile_app" ? "mobile_app" : "manual_app";
    const origin = eventSource === "mobile_app" ? "mobile_timer" : "web_timer";
    const tagNames = optionalTagNames(body.tagNames);
    // An iPhone in front starts its own Live Activity. The web can't, and neither can an iPhone that was
    // in the background when its Watch started the block (it says so in the header).
    const startOnDevices = !["manual", "duplicate", "join"].includes(mode) &&
      (!request.headers.has("authorization") || request.headers.get(LIVE_ACTIVITY_START_HEADER) === "1");

    if (mode === "manual") {
      const now = new Date();
      const { startedAt, stoppedAt } = validateManualTimeEntryWindow({
        now,
        startedAt: requiredString(body.startedAt, "startedAt"),
        stoppedAt: requiredString(body.stoppedAt, "stoppedAt")
      });
      const saved = await createManualEntry(
        {
          projectId: optionalString(body.projectId),
          categoryId: optionalString(body.categoryId),
          placeId: optionalString(body.placeId),
          description: optionalString(body.description),
          startedAt,
          stoppedAt,
          ...(tagNames ? { tagNames } : {})
        },
        session,
        requestClientCommandId(request)
      );
      if (!saved.replayed) scheduleLiveActivityNotification(session);
      return NextResponse.json({ ok: true, id: saved.id }, { status: saved.replayed ? 200 : 201 });
    }

    if (mode === "stop") {
      const targetEntryId = optionalUuid(body.entryId, "entryId");
      const result = await processActivityEvent(
        {
          source: eventSource,
          type: "timer_stop",
          occurredAt: new Date(),
          rawPayload: targetEntryId
            ? { origin, stopScope: "entry", targetEntryId }
            : { origin }
        },
        session
      );
      scheduleLiveActivityNotification(session);
      return NextResponse.json(result, { status: 201 });
    }

    // Undo of a split: the block `splitEntryId` that splitting `entryId` made goes, and `entryId` takes its
    // end again (running again when that block ran). The client command id header makes a retry safe.
    if (mode === "join") {
      entryId = optionalUuid(body.entryId, "entryId") ?? null;
      const splitEntryId = optionalUuid(body.splitEntryId, "splitEntryId");
      if (!entryId || !splitEntryId) throw new BadRequestError("entryId and splitEntryId are required.");
      const result = await joinSplitEntries(entryId, { splitEntryId, clientCommandId: requestClientCommandId(request) }, session);
      scheduleLiveActivityNotification(session, { startOnDevices });
      // The joined block as it is now, so the timer shows it without waiting for the day to load again.
      return NextResponse.json({ ok: true, ...result, entry: await getTimeEntryById(session, entryId) }, { status: 200 });
    }

    // Card G: Split (at `splitAt`) or Duplicate a block, `entryId`, with every detail, in one transaction;
    // `expectedUpdatedAt` refuses a block changed elsewhere (409), and the client command id header makes
    // a retry safe. A running block splits too: its second part keeps running (owner 28 Oct 2026).
    const splitRunning = mode === "split-running";
    const copyEntryId = (mode === "split" || mode === "duplicate" || splitRunning)
      ? optionalUuid(body.entryId, "entryId")
      : undefined;
    if ((durableCopy || splitRunning) && !copyEntryId) throw new BadRequestError("entryId is required.");
    if (copyEntryId) {
      entryId = copyEntryId;
      const expectedUpdatedAt = body.expectedUpdatedAt == null ? undefined : ExpectedUpdatedAtSchema.parse(body.expectedUpdatedAt);
      const clientCommandId = requestClientCommandId(request);
      if (durableCopy && (!expectedUpdatedAt || !clientCommandId)) {
        throw new BadRequestError("A durable copy requires the block version and a client command ID.");
      }
      const command = { expectedUpdatedAt, clientCommandId, ...(durableCopy ? { durableCopy } : {}) };
      let result;
      if (splitRunning) {
        if (!clientCommandId) throw new BadRequestError("A running split requires a client command ID.");
        result = await splitRunningEntry(copyEntryId, {
          clientCommandId, splitAt: requiredTimestamp(body.splitAt, "splitAt")
        }, session);
      } else if (mode === "split") {
        result = await splitFinishedEntry(copyEntryId, {
          ...command, splitAt: requiredTimestamp(body.splitAt, "splitAt"), source: eventSource
        }, session);
      } else {
        result = await duplicateFinishedEntry(copyEntryId, command, session);
      }
      scheduleLiveActivityNotification(session, { startOnDevices });
      // Both blocks as they are now (on a repeat too): whether the second part runs is read from them.
      const reader = session;
      const entries = (await Promise.all([copyEntryId, result.newEntryId].map((id) => id ? getTimeEntryById(reader, id) : null)))
        .filter((entry) => entry !== null);
      return NextResponse.json({ ok: true, ...result, entries }, { status: result.replayed ? 200 : 201 });
    }
    if (mode === "duplicate") throw new BadRequestError("entryId is required.");

    if (mode === "split") {
      await splitActiveEntry(session);
      scheduleLiveActivityNotification(session, { startOnDevices });
      return NextResponse.json({ ok: true }, { status: 201 });
    }

    const startedAt = optionalTimestamp(body.startedAt, "startedAt");
    const expectedRunningEntryId = optionalUuid(body.expectedRunningEntryId, "expectedRunningEntryId");
    if (expectedRunningEntryId && (eventSource !== "manual_app" || startedAt)) {
      throw new BadRequestError("Switch activity must use the current time on the web.");
    }
    // Older deployments reject guarded modes instead of processing them as an unfenced Start.
    const watchStart = mode === "watch-start";
    const repeatableStart = mode === "start-command" || watchStart;
    const startCommandId = repeatableStart ? requestClientCommandId(request) : undefined;
    const startScope = repeatableStart ? WebStartScopeSchema.parse(body.startCommand) : undefined;
    if (repeatableStart) {
      if (!startScope || !startCommandId || eventSource !== (watchStart ? "mobile_app" : "manual_app") ||
          (watchStart && startScope.activeEntryId !== null) ||
          (expectedRunningEntryId && startScope.activeEntryId !== expectedRunningEntryId)) {
        throw new BadRequestError(watchStart
          ? "To start from the Watch, use the original account and workspace with no block recording."
          : "A web Start command requires its original account, workspace and running block.");
      }
      if (startScope.userId !== session.userId || startScope.workspaceId !== session.workspaceId) {
        return NextResponse.json({ error: "The account or workspace changed. Start again in the current workspace." }, { status: 409 });
      }
    }
    const startPrecondition = startScope ? startScope.activeEntryId : expectedRunningEntryId;
    const occurredAt = startedAt ? new Date(startedAt) : new Date();
    const rawPayload = {
      origin: watchStart ? "watch_timer_start" : origin,
      ...(startedAt ? { startedAt } : {}),
      ...(tagNames ? { tagNames } : {})
    };

    const result = await processActivityEvent(
      {
        source: eventSource,
        type: "timer_start",
        occurredAt,
        ...(startCommandId ? { clientEventId: `${watchStart ? "watch" : "web"}-timer-start:${startCommandId}` } : {}),
        projectId: optionalString(body.projectId),
        categoryId: optionalString(body.categoryId),
        placeId: optionalString(body.placeId),
        description: optionalString(body.description),
        rawPayload
      },
      session,
      ...(watchStart ? [{ watchStart: true }] : startPrecondition !== undefined ? [{ expectedRunningEntryId: startPrecondition }] : [])
    );
    scheduleLiveActivityNotification(session, { startOnDevices });
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    const response = authErrorResponse(error);
    if (response) return response;
    if (error instanceof TimeEntryNotFoundError) {
      return NextResponse.json({ error: error.message }, { status: 404 });
    }
    if (error instanceof TimeEntryConflictError && session && entryId) {
      const entry = await getTimeEntryById(session, entryId);
      return NextResponse.json({ error: error.message, code: "time_entry_details_conflict", entry }, { status: 409 });
    }
    if (error instanceof TimeEntryValidationError) {
      return NextResponse.json({ error: error.message }, { status: 422 });
    }
    if (error instanceof TimerReplacementWindowError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof TimerStopBeforeStartError || error instanceof TimerSwitchConflictError ||
        error instanceof ManualEntryAlreadySavedError) {
      return NextResponse.json({ code: error.code, error: error.message }, { status: error.status });
    }
    if (error instanceof TimerMutationBusyError) {
      return NextResponse.json(
        { code: error.code, error: error.message },
        { status: error.status }
      );
    }
    if (
      error instanceof ZodError ||
      error instanceof BadRequestError ||
      error instanceof ManualTimeEntryValidationError
    ) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Dayframe timer action failed", error);
    return NextResponse.json(
      {
        error:
          "Unable to save this block. Confirm the hosted database migrations are applied, then try again."
      },
      { status: 500 }
    );
  }
}

class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadRequestError";
  }
}

function optionalString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalUuid(value: unknown, field: string) {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = z.string().uuid().safeParse(value);
  if (!parsed.success) throw new BadRequestError(`${field} must be a valid UUID.`);
  return parsed.data;
}

async function parseJsonBody(request: Request): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    throw new BadRequestError("Request body must be valid JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BadRequestError("Request body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, field: string) {
  const next = optionalString(value);
  if (!next) throw new BadRequestError(`${field} is required.`);
  return next;
}

function requiredTimestamp(value: unknown, field: string) {
  const next = optionalTimestamp(value, field);
  if (!next) throw new BadRequestError(`${field} is required.`);
  return next;
}

function requestClientCommandId(request: Request) {
  const header = request.headers.get(TIME_ENTRY_CLIENT_COMMAND_ID_HEADER);
  if (header === null) return undefined;
  const parsed = TimeEntryClientCommandIdSchema.safeParse(header);
  if (!parsed.success) throw new BadRequestError(`${TIME_ENTRY_CLIENT_COMMAND_ID_HEADER} is malformed.`);
  return parsed.data;
}

function optionalTimestamp(value: unknown, field: string) {
  const next = optionalString(value);
  if (!next) return undefined;
  const parsed = new Date(next);
  if (Number.isNaN(parsed.getTime())) throw new BadRequestError(`${field} must be a valid date.`);
  if (parsed.getTime() > Date.now()) throw new BadRequestError(`${field} cannot be in the future.`);
  return parsed.toISOString();
}

function optionalTagNames(value: unknown) {
  if (value === undefined) return undefined;
  return z.array(TagNameSchema).max(24).parse(value);
}
