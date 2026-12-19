import { TIMER_TRIP_CLASH_REVIEW_TYPE } from "@dayframe/shared";
import { query } from "./db";
import { placeDisplayNameSql } from "./place-display";
import type { RequestSession } from "./session";

export type GlobalSearchResult = {
  id: string;
  kind: "activity" | "entry" | "place" | "category" | "tag" | "review";
  label: string;
  detail: string;
  occurredAt: string | null;
  entryId: string | null;
  categoryId: string | null;
  categoryName: string | null;
  categoryColor: string | null;
  placeId: string | null;
  visitPlace?: string | null;
  description: string | null;
  tagNames: string[];
  startedAt: string | null;
  stoppedAt: string | null;
  durationSeconds: number | null;
};

type SearchRow = GlobalSearchResult & {
  rank: number;
};

export async function searchDayframe(
  searchTerm: string,
  session: RequestSession,
  limit = 20
): Promise<GlobalSearchResult[]> {
  const normalized = searchTerm.trim().replace(/\s+/g, " ");
  if (normalized.length < 2 || normalized.length > 256) return [];
  const hashtags = new Set<string>();
  const text = normalized.split(" ").filter((word) => {
    if (!/^#[^#]+$/.test(word)) return true;
    hashtags.add(word.slice(1).toLowerCase());
    return false;
  }).join(" ");
  if (hashtags.size > 8) return [];

  const result = await query<SearchRow>(
    `with block_matches as (
       select te.id,
              te.description,
              te.started_at,
              te.stopped_at,
              cat.id as category_id,
              cat.name as category_name,
              cat.color as category_color,
              pl.id as place_id,
              coalesce(${placeDisplayNameSql("pl")}, te.place_label) as place_name,
              case when $3 <> '' and te.stopped_at is not null and (
                coalesce(${placeDisplayNameSql("pl")}, te.place_label) ilike '%' || $3 || '%'
                or pl.name ilike '%' || $3 || '%'
              ) then coalesce(${placeDisplayNameSql("pl")}, te.place_label) end as visit_place,
              te.place_label,
              te.workspace_id,
              greatest(0, extract(epoch from (coalesce(te.stopped_at, now()) - te.started_at)))::int as duration_seconds
       from time_entries te
       left join categories cat on cat.id = te.category_id and cat.workspace_id = te.workspace_id
       left join places pl on pl.id = te.place_id and pl.workspace_id = te.workspace_id
       where te.workspace_id = $1
         and te.user_id = $2
         and te.review_status <> 'ignored'
         and not exists (
           select 1 from unnest($6::text[]) requested(name)
           where not exists (
             select 1 from time_entry_tags link
             join tags actual on actual.id = link.tag_id and actual.workspace_id = link.workspace_id
             where link.workspace_id = te.workspace_id and link.time_entry_id = te.id
               and lower(actual.name) = requested.name
           )
         )
         and (
           $3 = '' or coalesce(te.description, '') ilike '%' || $3 || '%'
           or coalesce(cat.name, '') ilike '%' || $3 || '%'
           or coalesce(${placeDisplayNameSql("pl")}, te.place_label, '') ilike '%' || $3 || '%'
           or coalesce(pl.name, '') ilike '%' || $3 || '%'
           -- Match the block without filtering the tags carried into Start again.
           or exists (
             select 1
             from time_entry_tags link
             join tags matched_tag on matched_tag.id = link.tag_id and matched_tag.workspace_id = link.workspace_id
             where link.time_entry_id = te.id
               and link.workspace_id = te.workspace_id
               and matched_tag.name ilike '%' || $3 || '%'
           )
         )
     ),
     recent_matches as (
       select * from block_matches
       order by (visit_place is not null) desc, started_at desc, id
       limit $4
     ),
     matching_entries as (
       select rm.*, array(
         select distinct tag.name from time_entry_tags tet
         join tags tag on tag.id = tet.tag_id and tag.workspace_id = tet.workspace_id
         where tet.time_entry_id = rm.id and tet.workspace_id = rm.workspace_id
         order by tag.name
       ) as tag_names
       from recent_matches rm
     ),
     candidates as (
       select 'entry:' || me.id::text as id,
              'entry'::text as kind,
              coalesce(nullif(btrim(me.description), ''), me.category_name, 'No activity') as label,
              concat_ws(' · ', me.category_name, me.place_name) as detail,
              me.started_at as occurred_at,
              me.id as entry_id,
              me.category_id,
              me.category_name,
              me.category_color,
              me.place_id,
              me.description,
              me.tag_names,
              me.started_at,
              me.stopped_at,
              me.duration_seconds,
              -- Reserve history before the global limit even when many saved names match.
              case when me.visit_place is not null then 120 else 69 end as rank
       from matching_entries me
       union all
       select 'activity:' || latest.id::text,
              'activity',
              coalesce(nullif(btrim(latest.description), ''), latest.category_name, 'No activity'),
              concat_ws(' · ', 'Start again', latest.category_name),
              latest.started_at,
              latest.id,
              latest.category_id,
              latest.category_name,
              latest.category_color,
              latest.place_id,
              latest.description,
              latest.tag_names,
              latest.started_at,
              latest.stopped_at,
              latest.duration_seconds,
              70
       from (
         select unique_activity.* from (
           select distinct on (
             lower(coalesce(me.description, '')),
             coalesce(me.category_id::text, ''),
             coalesce(me.place_id::text, ''),
             coalesce(lower(btrim(me.place_label)), ''),
             array_to_string(me.tag_names, '|')
           ) me.*
           from matching_entries me
           where cardinality($6::text[]) = 0 and nullif(btrim(coalesce(me.description, '')), '') is not null
             and me.stopped_at is not null
           order by lower(coalesce(me.description, '')),
                    coalesce(me.category_id::text, ''),
                    coalesce(me.place_id::text, ''),
                    coalesce(lower(btrim(me.place_label)), ''),
                    array_to_string(me.tag_names, '|'),
                    me.started_at desc
         ) unique_activity order by unique_activity.started_at desc, unique_activity.id
         limit 3
       ) latest
       union all
       select 'category:' || c.id::text, 'category', c.name, 'Activity', null, null,
              c.id, c.name, c.color, null, null, array[]::text[], null, null, null,
              case when lower(c.name) = lower($3) then 110 when c.name ilike $3 || '%' then 90 else 60 end
       from categories c
       where cardinality($6::text[]) = 0 and c.workspace_id = $1 and c.is_archived = false and c.name ilike '%' || $3 || '%'
       union all
       select 'place:' || p.id::text, 'place', ${placeDisplayNameSql("p")}, case when p.role is null then '' else p.name end, null, null,
              p.default_category_id, c.name, c.color, p.id, p.default_activity_description,
              array[]::text[], null, null, null,
              case when p.id = (select place_id from recent_matches
                                where visit_place is not null and place_id is not null
                                order by started_at desc, id limit 1) then 130
                   when lower(${placeDisplayNameSql("p")}) = lower($3) or lower(p.name) = lower($3) then 110
                   when ${placeDisplayNameSql("p")} ilike $3 || '%' or p.name ilike $3 || '%' then 90 else 60 end
       from places p
       left join categories c on c.id = p.default_category_id and c.workspace_id = p.workspace_id
       where cardinality($6::text[]) = 0 and p.workspace_id = $1 and p.archived_at is null and (${placeDisplayNameSql("p")} ilike '%' || $3 || '%' or p.name ilike '%' || $3 || '%')
       union all
       select 'tag:' || t.id::text, 'tag', t.name, 'Tag', null, null,
              null, null, null, null, null, array[t.name], null, null, null,
              case when lower(t.name) = lower($3) then 110 when t.name ilike $3 || '%' then 90 else 60 end
       from tags t
       where cardinality($6::text[]) = 0 and t.workspace_id = $1 and t.name ilike '%' || $3 || '%'
       union all
       select 'review:' || r.id::text, 'review', r.title, 'Open review item',
              coalesce(r.suggested_started_at, r.created_at), null, r.suggested_category_id,
              c.name, c.color, r.suggested_place_id, null, array[]::text[],
              r.suggested_started_at, r.suggested_stopped_at, null,
              case when lower(r.title) = lower($3) then 105 when r.title ilike $3 || '%' then 85 else 65 end
       from review_items r
       left join categories c on c.id = r.suggested_category_id and c.workspace_id = r.workspace_id
       where cardinality($6::text[]) = 0 and r.workspace_id = $1 and r.user_id = $2 and r.status = 'open'
         -- A timer that ran into a trip asks on its block with its own UI later; until then ⌘K never offers it as an
         -- ordinary "?" the List would not show (Codex r1 on #613).
         and r.type <> $5
         and r.title ilike '%' || $3 || '%'
     )
     select id, kind, label, detail,
            case when kind = 'entry' then (select rm.visit_place from recent_matches rm where rm.id = entry_id) end as "visitPlace",
            occurred_at as "occurredAt", entry_id as "entryId",
            category_id as "categoryId", category_name as "categoryName",
            category_color as "categoryColor", place_id as "placeId",
            description, tag_names as "tagNames", started_at as "startedAt",
            stopped_at as "stoppedAt", duration_seconds as "durationSeconds", rank
     from candidates
     order by rank desc, occurred_at desc nulls last, label, id
     limit $4`,
    [session.workspaceId, session.userId, text, Math.min(Math.max(limit, 1), 40), TIMER_TRIP_CLASH_REVIEW_TYPE, [...hashtags]]
  );

  return result.rows.map((row) => {
    const publicResult = { ...row };
    delete (publicResult as Partial<SearchRow>).rank;
    return publicResult;
  });
}
