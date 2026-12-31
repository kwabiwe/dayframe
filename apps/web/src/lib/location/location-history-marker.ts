import type { RequestSession } from "@/lib/session";
import { query } from "@/lib/db";

/** The last Clear history of this account: readings sent without it are from before it, or can't show they aren't. */
export async function readLocationHistoryMarker(session: Pick<RequestSession, "workspaceId" | "userId">) {
  const { rows: [purge] } = await query<{ purgedAt: Date }>(
    `select purged_at as "purgedAt" from dayframe_sync.location_evidence_purges
      where workspace_id = $1 and user_id = $2`, [session.workspaceId, session.userId]);
  return purge?.purgedAt.toISOString();
}
