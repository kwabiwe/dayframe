import { NextResponse } from "next/server";
import { serverBuildMetadata } from "@/lib/build-metadata";
import { authErrorResponse } from "@/lib/api-errors";
import { isMissingRequiredColumnError } from "@/lib/db";
import { resolveRequestSession } from "@/lib/ingest-auth";
import { getBootstrapData, getPlacesBootstrap } from "@/lib/queries";
import { viewerTimeZoneIfSentForRequest } from "@/lib/viewer-time-zone-server";
import { getServerLocationRolloutMode } from "@/lib/location/location-rollout";
import { scheduleLiveActivityRetry } from "@/lib/live-activity-post-response";

export async function GET(request: Request) {
  try {
    const session = await resolveRequestSession(request);
    const url = new URL(request.url);
    const savedPlaceVisitsOnly = process.env.DAYFRAME_LOCATION_SAVED_PLACES_ONLY === "1";
    if (url.searchParams.get("scope") === "places") {
      return NextResponse.json({ ...await getPlacesBootstrap(session), savedPlaceVisitsOnly }, {
        headers: { "Cache-Control": "private, no-store" }
      });
    }
    const data = await getBootstrapData(session, {
      selectedDate: url.searchParams.get("date"),
      ...(request.headers.get("x-dayframe-bootstrap-scope") === "mobile" ? { mobileView: true } : {}),
      // Only the web sends the zone cookie; the iPhone's ranges are unchanged.
      timeZone: viewerTimeZoneIfSentForRequest(request)
    });
    scheduleLiveActivityRetry(session);
    return NextResponse.json({
      ...data,
      savedPlaceVisitsOnly,
      serverBuild: serverBuildMetadata(),
      locationRolloutMode: getServerLocationRolloutMode()
    });
  } catch (error) {
    const response = authErrorResponse(error);
    if (response) return response;
    if (isMissingRequiredColumnError(error)) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    throw error;
  }
}
