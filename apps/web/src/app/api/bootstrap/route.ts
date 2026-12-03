import { NextResponse } from "next/server";
import { z } from "zod";
import { serverBuildMetadata } from "@/lib/build-metadata";
import { authErrorResponse } from "@/lib/api-errors";
import { isMissingRequiredColumnError } from "@/lib/db";
import { resolveRequestSession } from "@/lib/ingest-auth";
import { getBootstrapData, getPlacesBootstrap } from "@/lib/queries";
import { mondayOfDateKey, normalizeViewerTimeZone } from "@/lib/viewer-time-zone";
import { viewerTimeZoneIfSentForRequest } from "@/lib/viewer-time-zone-server";
import { getServerLocationRolloutMode, savedPlaceVisitsOnlyEnabled } from "@/lib/location/location-rollout";
import { scheduleLiveActivityRetry } from "@/lib/live-activity-post-response";

const PRIVATE_BOOTSTRAP_HEADERS = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  try {
    const session = await resolveRequestSession(request);
    const url = new URL(request.url);
    const savedPlaceVisitsOnly = savedPlaceVisitsOnlyEnabled();
    if (url.searchParams.get("scope") === "places") {
      return NextResponse.json({ ...await getPlacesBootstrap(session), savedPlaceVisitsOnly }, {
        headers: PRIVATE_BOOTSTRAP_HEADERS
      });
    }
    const mobileView = request.headers.get("x-dayframe-bootstrap-scope") === "mobile";
    const archiveWeek = z.iso.date().safeParse(url.searchParams.get("calendarWeek"));
    const calendarArchive = mobileView && archiveWeek.success ? {
      week: mondayOfDateKey(archiveWeek.data),
      timeZone: normalizeViewerTimeZone(url.searchParams.get("calendarTz"))
    } : undefined;
    const data = await getBootstrapData(session, {
      selectedDate: url.searchParams.get("date"),
      ...(mobileView && { mobileView }),
      ...(calendarArchive && { calendarArchive }),
      // Only the web sends the zone cookie; the iPhone's ranges are unchanged.
      timeZone: viewerTimeZoneIfSentForRequest(request)
    });
    scheduleLiveActivityRetry(session);
    return NextResponse.json({
      ...data,
      savedPlaceVisitsOnly,
      serverBuild: serverBuildMetadata(),
      locationRolloutMode: getServerLocationRolloutMode()
    }, { headers: PRIVATE_BOOTSTRAP_HEADERS });
  } catch (error) {
    const response = authErrorResponse(error);
    if (response) return response;
    if (isMissingRequiredColumnError(error)) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    throw error;
  }
}
