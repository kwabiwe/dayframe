import { query } from "./db";
import type { RequestSession } from "./session";

// Hash row identities and tuple versions inside Postgres. This includes deletes and
// edits even on tables without updated_at. Never pull journal bodies or entry lists
// for a check. Only the owner's journal and the selected workspace's catalog count.
const workspaceCatalogues = ["categories", "tags", "places", "projects", "clients", "automation_rules"];
const ownerRecords = ["review_items", "activity_events", "learned_places", "stay_segments", "location_name_patterns"];

const workspaceFingerprints = workspaceCatalogues.map((table) => `(
  select md5(string_agg(id::text || ':' || xmin::text, ',' order by id))
    from public.${table} where workspace_id = $1
)`);
const ownerFingerprints = ownerRecords.map((table) => `(
  select md5(string_agg(id::text || ':' || xmin::text, ',' order by id))
    from public.${table} where workspace_id = $1 and user_id = $2
)`);

const dashboardRevisionSql = `select md5(jsonb_build_array(
  $1::uuid, $2::uuid, $3::text,
  (select xmin::text from public.users where id = $2),
  (select md5(string_agg(w.id::text || ':' || w.xmin::text || ':' || wm.xmin::text, ',' order by w.id))
     from public.workspace_members wm join public.workspaces w on w.id = wm.workspace_id where wm.user_id = $2),
  (select revision from dayframe_sync.completed_entry_revisions where workspace_id = $1 and user_id = $2),
  (select md5(string_agg(id::text || ':' || xmin::text, ',' order by id))
     from public.time_entries where workspace_id = $1 and user_id = $2 and stopped_at is null),
  (select md5(string_agg(tag_id::text || ':' || uses::text, ',' order by tag_id))
     from (select tag_id, count(*) as uses from public.time_entry_tags where workspace_id = $1 group by tag_id) counts),
  ${[...workspaceFingerprints, ...ownerFingerprints].join(",\n")}
)::text) as revision`;

/** Read before loading the snapshot. A concurrent change can cause a repeat read, never an
 * acknowledgement of data the snapshot missed. The context binds the marker to its view. */
export async function getDashboardRevision(session: RequestSession, context: string) {
  const { rows } = await query<{ revision: string }>(
    dashboardRevisionSql, [session.workspaceId, session.userId, context]
  );
  return rows[0].revision;
}
