import { NextResponse } from "next/server";
import { z } from "zod";
import { DASHBOARD_REVISION_HEADER, DASHBOARD_SCOPE_HEADER } from "@dayframe/shared";
import { serverBuildMetadata } from "@/lib/build-metadata";
import { authErrorResponse } from "@/lib/api-errors";
import { isMissingRequiredColumnError } from "@/lib/db";
import { resolveRequestSession } from "@/lib/ingest-auth";
import { getBootstrapData, getPlacesBootstrap } from "@/lib/queries";
import { getDashboardRevision } from "@/lib/dashboard-revision";
import { mondayOfDateKey, normalizeViewerTimeZone, zonedDateKey } from "@/lib/viewer-time-zone";
import { viewerTimeZoneIfSentForRequest } from "@/lib/viewer-time-zone-server";
import { readLocationHistoryMarker } from "@/lib/location/location-history-marker";
import { getServerLocationRolloutMode, savedPlaceVisitsOnlyEnabled } from "@/lib/location/location-rollout";
import { scheduleLiveActivityRetry } from "@/lib/live-activity-post-response";

const PRIVATE_BOOTSTRAP_HEADERS = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  try {
    const session = await resolveRequestSession(request);
    const url = new URL(request.url);
    if (url.searchParams.get("scope") === "places") {
      return NextResponse.json(await getPlacesBootstrap(session), {
        headers: PRIVATE_BOOTSTRAP_HEADERS
      });
    }
    const mobileView = request.headers.get("x-dayframe-bootstrap-scope") === "mobile";
    const archiveWeek = z.iso.date().safeParse(url.searchParams.get("calendarWeek"));
    const calendarArchive = mobileView && archiveWeek.success ? {
      week: mondayOfDateKey(archiveWeek.data),
      timeZone: normalizeViewerTimeZone(url.searchParams.get("calendarTz"))
    } : undefined;
    const selectedDate = url.searchParams.get("date");
    const timeZone = viewerTimeZoneIfSentForRequest(request);
    const compactDashboard = request.headers.get(DASHBOARD_SCOPE_HEADER) === "1";
    const savedPlaceVisitsOnly = savedPlaceVisitsOnlyEnabled();
    const locationRolloutMode = getServerLocationRolloutMode();
    const serverBuild = serverBuildMetadata();
    // Before a phone captures anything it must know which clearing its readings come after; none are kept in saved-places mode.
    const locationHistoryMarker = mobileView && !savedPlaceVisitsOnly ? await readLocationHistoryMarker(session) : undefined;
    const dashboardRevision = compactDashboard ? await getDashboardRevision(session, JSON.stringify({
      selectedDate, timeZone, today: zonedDateKey(new Date(), timeZone ?? "UTC"), mobileView, calendarArchive,
      savedPlaceVisitsOnly, locationRolloutMode, serverBuild, locationHistoryMarker
    })) : undefined;
    if (dashboardRevision && dashboardRevision === request.headers.get(DASHBOARD_REVISION_HEADER)) {
      // Delivery can become due independently of any dashboard change. Keep this
      // repair path for Lock Screen activities even when no snapshot is needed.
      scheduleLiveActivityRetry(session);
      return new NextResponse(null, {
        status: 204, headers: { ...PRIVATE_BOOTSTRAP_HEADERS, [DASHBOARD_REVISION_HEADER]: dashboardRevision }
      });
    }
    const data = await getBootstrapData(session, {
      selectedDate,
      ...(mobileView && { mobileView }),
      ...(compactDashboard && { compactHistory: true }),
      ...(calendarArchive && { calendarArchive }),
      // Only the web sends the zone cookie; the iPhone's ranges are unchanged.
      timeZone
    });
    scheduleLiveActivityRetry(session);
    return NextResponse.json({
      ...data,
      ...(dashboardRevision && { dashboardRevision }),
      savedPlaceVisitsOnly,
      serverBuild,
      ...(locationHistoryMarker && { locationHistoryMarker }),
      locationRolloutMode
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
