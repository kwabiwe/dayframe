import { NextResponse } from "next/server";
import { authErrorResponse } from "@/lib/api-errors";
import { resolveRequestSession } from "@/lib/ingest-auth";
import { getTimerState } from "@/lib/timer-state";
import { WEB_TIMER_POLL_SCOPE_HEADER, webTimerPollOwner } from "@/lib/timer-state-poll";

export async function GET(request: Request) {
  try {
    const session = await resolveRequestSession(request, {
      allowIngestToken: true,
      requiredScopes: ["time:read"]
    });
    const state = await getTimerState(session);
    const includeOwner = request.headers.get(WEB_TIMER_POLL_SCOPE_HEADER) === "1" && session.authMode !== "token";
    return NextResponse.json(includeOwner
      ? { ...state, pollOwner: webTimerPollOwner(session.workspaceId, session.userId) }
      : state, {
      headers: {
        "Cache-Control": "private, no-store"
      }
    });
  } catch (error) {
    const response = authErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
