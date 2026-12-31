import { locationRequestDiagnostics } from "@/lib/location/location-sync-diagnostics";
import { SyncOperationError, syncFailureMetadata, withSyncTransaction } from "@/lib/sync-transaction";
import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { isLockNotAvailableError, isStatementTimeoutError } from "@/lib/db";
import { authErrorResponse } from "@/lib/api-errors";
import { resolveRequestSession } from "@/lib/ingest-auth";
import { openReviewCountFor, withReviewCount } from "@/lib/review-count";
import { wantsReviewCardCount } from "@/lib/review-card-count";
import {
  ingestLocationEvidence,
  LOCATION_EVIDENCE_BODY_LIMIT_BYTES,
  LocationIngestError
} from "@/lib/location/location-ingest-service";

const PRIVATE_LOCATION_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  Vary: "Authorization, Cookie"
};

function privateJson(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: PRIVATE_LOCATION_HEADERS });
}

async function readEvidenceBody(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";

  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();

      bytes += value.byteLength;
      if (bytes > LOCATION_EVIDENCE_BODY_LIMIT_BYTES) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export const maxDuration = 15;

export async function POST(request: Request) {
  const startedAt = Date.now();
  const diagnostics = locationRequestDiagnostics("evidence", startedAt);
  const respond = (body: Record<string, unknown>, status = 200, error?: unknown) =>
    diagnostics.finish(privateJson(body, status), error, status >= 400 ? body : undefined);
  try {
    const contentLength = Number(request.headers.get("content-length") ?? 0);
    if (contentLength > LOCATION_EVIDENCE_BODY_LIMIT_BYTES) {
      return respond({ error: "Location evidence batch is too large." }, 413);
    }
    const session = await resolveRequestSession(request);
    const text = await readEvidenceBody(request);
    if (text === null) {
      return respond({ error: "Location evidence batch is too large." }, 413);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return respond({ error: "Location evidence body must be valid JSON." }, 400);
    }
    const result = await ingestLocationEvidence(body, session, undefined, {signal: request.signal, deadlineAt: startedAt + 8_000, onLocationStage: diagnostics.onLocationStage});
    // The phone schedules its evening Review reminder from this count.
    return respond(withReviewCount(result, await openReviewCountFor(session, { cards: wantsReviewCardCount(request) })), result.duplicateBatch ? 200 : 201);
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) {
      for (const [key, value] of Object.entries(PRIVATE_LOCATION_HEADERS)) authResponse.headers.set(key, value);
      return diagnostics.finish(authResponse, error);
    }
    if (error instanceof LocationIngestError) {
      return respond({ error: error.message, code: error.code }, error.status, error);
    }
    if (error instanceof ZodError) {
      return respond({ error: "Invalid location evidence batch." }, 400);
    }
    if (isLockNotAvailableError(error) || isStatementTimeoutError(error) || error instanceof SyncOperationError) {
      return respond({
        error: "Location processing is busy. The saved evidence will retry automatically.",
        code: "location_processing_busy",
        ...syncFailureMetadata(error),
        ...(isLockNotAvailableError(error) ? { reason: "lock_unavailable" } : {}),
        retryAfterMs: 5_000
      }, 503, error);
    }
    return respond({ error: "Unable to sync location evidence." }, 500, error);
  }
}

export async function DELETE(request: Request) {
  try {
    const session = await resolveRequestSession(request);
    // The website names whose history the person confirmed: another tab may have changed the account or
    // workspace since. The iPhone's own token already names its owner.
    const confirmed = await request.json().catch(() => null) as { userId?: unknown; workspaceId?: unknown } | null;
    if ((confirmed || !request.headers.has("authorization")) &&
        (confirmed?.userId !== session.userId || confirmed?.workspaceId !== session.workspaceId)) {
      return privateJson({
        error: "The account or workspace changed. Reload this page, then try again.", code: "location_owner_changed"
      }, 409);
    }
    const owner = [session.workspaceId, session.userId];
    const deleted = await withSyncTransaction("location_evidence_delete", async ({ client, phase }) => {
      // Use replay's owner lock so a purge cannot remove evidence that an in-flight replay is using.
      phase("owner_lock");
      await client.query("select pg_advisory_xact_lock(hashtext($1), hashtext($2))", owner);
      phase("effect");
      // A batch already on its way from the phone must not bring the cleared readings back.
      const { rows: [purge] } = await client.query<{ purgedAt: Date }>(
        `insert into dayframe_sync.location_evidence_purges (workspace_id, user_id, purged_at)
         values ($1, $2, clock_timestamp())
         on conflict (workspace_id, user_id) do update
           set purged_at = greatest(location_evidence_purges.purged_at, excluded.purged_at)
         returning purged_at as "purgedAt"`, owner
      );
      const result = await client.query(
        `delete from location_evidence where workspace_id = $1 and user_id = $2`, owner
      );
      return { deletedEvidenceCount: result.rowCount ?? 0, historyMarker: purge.purgedAt.toISOString() };
    }, { signal: request.signal });
    // The marker lets the phone that asked send what it captures from now on.
    return privateJson({ ok: true, ...deleted });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) {
      for (const [key, value] of Object.entries(PRIVATE_LOCATION_HEADERS)) authResponse.headers.set(key, value);
      return authResponse;
    }
    if (isLockNotAvailableError(error) || isStatementTimeoutError(error) || error instanceof SyncOperationError) {
      return privateJson({ error: "Location processing is busy. Try deleting again.", code: "location_processing_busy" }, 503);
    }
    console.error("Location evidence deletion failed", {
      name: error instanceof Error ? error.name : "UnknownError"
    });
    return privateJson({ error: "Unable to delete recent location evidence." }, 500);
  }
}
