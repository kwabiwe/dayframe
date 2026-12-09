import { createHash } from "node:crypto";
import {
  REVIEW_PRESENTATION_MAX_IDS,
  REVIEW_PRESENTATION_TIMER_TRIP_CLASH_MAX_OVERLAP_SECONDS,
  REVIEW_PRESENTATION_VERSION,
  TIMER_TRIP_CLASH_EVENT_TYPE,
  TIMER_TRIP_CLASH_REVIEW_TYPE,
  timerTripClashQuestion,
  ReviewPresentationResponseSchema,
  ReviewTimerTripClashPresentationSchema,
  type CompletedTodayEntryPresentation,
  type LegacyReviewEntryPresentation,
  type ReviewPresentationRecord,
  type ReviewPresentationRequest,
  type ReviewPresentationResponse,
  type ReviewProposalPresentation
} from "@dayframe/shared";
import type pg from "pg";
import { withSyncTransaction, type SyncTransactionOptions } from "./sync-transaction";
import { canonicalJson, isoOrNull, reviewProposalHash } from "./review-proposal-hash";
import type { RequestSession } from "./session";
import { visibleOpenReviewSql, foldedOutingMemberSql, OUTING_STAYS_SQL, outingStaysFromRows } from "./review-card-count";
import { placeDisplayNameSql } from "./place-display";

const COLLECTION_LIMIT = 5_000;
const SQL_COLLECTION_LIMIT = COLLECTION_LIMIT + 1;

type ReviewRow = {
  suggestedCategoryId: string | null;
  suggestedPlaceId: string | null;
  id: string;
  eventId: string | null;
  locationSegmentId: string | null;
  type: string;
  title: string;
  status: "open" | "accepted" | "ignored";
  categoryId: string | null;
  categoryName: string | null;
  categoryColor: string | null;
  placeId: string | null;
  placeLabel: string | null;
  startedAt: Date | string | null;
  stoppedAt: Date | string | null;
  confidence: string;
  createdAt: Date | string;
  semanticRevision: Date | string | null;
  eventSource: string | null;
  eventType: string | null;
  canonicalEntryIds: string[] | null;
  /** Stops on a time-away journey; null for every other Review item. */
  timeAwayStopCount: number | null;
  routeLabel: string | null;
  outingKey?: string | null;
  outingRole?: string | null;
  outingTravelMode?: string | null;
  learnedName?: boolean | null;
  venuePlaceId?: string | null;
  /** A timer-trip clash's event payload (null for every other Review item). */
  clashPayload?: Record<string, unknown> | null;
};

type LegacyRow = {
  id: string;
  eventId: string | null;
  projectId: string | null;
  projectName: string | null;
  projectColor: string | null;
  clientName: string | null;
  title: string;
  categoryId: string | null;
  categoryName: string | null;
  categoryColor: string | null;
  placeId: string | null;
  placeLabel: string | null;
  startedAt: Date | string | null;
  stoppedAt: Date | string | null;
  confidence: string;
  updatedAt: Date | string;
  source: string;
  description: string | null;
  placeKind: "saved" | "one_time" | null;
  durationSeconds: number | string;
  tagNames: string[] | null;
  linkedReviewItemId: string | null;
};

type EntryRow = {
  id: string;
  eventId: string | null;
  title: string;
  categoryId: string | null;
  categoryName: string | null;
  categoryColor: string | null;
  placeId: string | null;
  placeLabel: string | null;
  startedAt: Date | string;
  stoppedAt: Date | string;
  confidence: string;
  reviewStatus: "confirmed" | "accepted";
  updatedAt: Date | string;
  source: string;
};

type LookupEntryRow = EntryRow | LegacyRow;

type CountsRow = {
  globalCount: number | string;
  todayCount: number | string;
  openReviewItemIds: string[] | null;
  /** With the outing-count feature: the open outing map, or null beyond its limit. */
  outingStays?: Record<string, string> | null;
};

type InternalRecord = {
  record: ReviewPresentationRecord;
  sortAt: string;
  sortKind: "completed_entry" | "legacy_review_entry" | "review";
  recordId: string;
};

type Cursor = {
  version: 1;
  scope: string;
  snapshot: string;
  sortAt: string;
  sortKind: InternalRecord["sortKind"];
  recordId: string;
};

export class ReviewPresentationError extends Error {
  constructor(
    readonly code: "invalid_cursor" | "snapshot_changed" | "presentation_unavailable",
    message: string,
    readonly status = code === "snapshot_changed" ? 409 : 400
  ) {
    super(message);
    this.name = "ReviewPresentationError";
  }
}

/**
 * A bounded, read-only projection for Today and Review. It intentionally does
 * not reuse bootstrap's capped arrays: the response carries the coverage and
 * identity evidence required to materialise a saved Review action honestly.
 */
/** Optional presentation fields the requesting client understands. */
export type ReviewPresentationFeatures = {
  timeAway?: boolean; moveRoute?: boolean; outing?: boolean; outingCount?: boolean; learnedName?: boolean; venue?: boolean;
  timerTripClash?: boolean;
};

export async function getReviewPresentation(
  session: RequestSession,
  input: ReviewPresentationRequest,
  options: SyncTransactionOptions = {},
  features: ReviewPresentationFeatures = {}
): Promise<ReviewPresentationResponse> {
  const capturedAt = new Date().toISOString();
  const deadlineAt = options.deadlineAt ?? Date.now() + 8_000;
  return withSyncTransaction("review_presentation", async ({ client, phase }) => {
    phase("canonical_read");
    // Multiple bounded reads need one snapshot; no row locks or advisory locks
    // are acquired for presentation. Repeatable Read is selected by the
    // transaction owner at BEGIN, before its configuration SELECTs.

    // One client runs one query at a time: pg queues overlapping calls and warns that it will
    // refuse them in pg@9, so the reads are awaited in turn (no slower: they shared one connection).
    const counts = await loadCounts(client, session, input, features);
    const reviewRows = input.mode === "lookup" ? [] : await loadReviewRows(client, session, input);
    const legacyRows = input.mode === "lookup" ? [] : await loadLegacyRows(client, session, input);
    const entryRows = input.mode === "window" ? await loadCompletedTodayRows(client, session, input) : [];
    const lookup = input.mode === "lookup" ? await loadLookupRows(client, session, input) : { reviews: [], entries: [] };

    const allRecords = [
      ...reviewRows.map(toReviewRecord),
      ...legacyRows.map(toLegacyRecord),
      ...entryRows.map(toCompletedEntryRecord)
    ].sort(compareRecords);
    const boundedCollection = allRecords.length > COLLECTION_LIMIT;
    const collection = boundedCollection ? allRecords.slice(0, COLLECTION_LIMIT) : allRecords;
    const scope = scopeFor(input);
    const snapshotToken = snapshotFor(scope, counts, collection, lookup);
    const cursor = input.cursor ? parseCursor(input.cursor) : null;
    if (cursor && (cursor.scope !== scope || cursor.snapshot !== snapshotToken)) {
      throw new ReviewPresentationError(
        "snapshot_changed",
        "Review changed while this page was loading. Refresh the current view."
      );
    }
    const page = pageAfter(collection, cursor, input.limit);
    const next = !boundedCollection && page.hasMore
      ? encodeCursor({
          version: 1,
          scope,
          snapshot: snapshotToken,
          sortAt: page.records.at(-1)!.sortAt,
          sortKind: page.records.at(-1)!.sortKind,
          recordId: page.records.at(-1)!.recordId
        })
      : null;
    // A response is one page, not the whole server-side collection. Return
    // lineage for the Review records it actually exposes (or explicitly looks
    // up), so each page stays within the response bound and the mobile snapshot
    // merger can assemble complete linkage across its verified pages.
    const pageReviewIds = new Set(page.records.flatMap(({ record }) => (
      record.kind === "review" ? [record.reviewItemId] : []
    )));
    const links = linksFor([
      ...reviewRows.filter((row) => pageReviewIds.has(row.id)),
      ...lookup.reviews
    ]);
    const response: ReviewPresentationResponse = {
      version: REVIEW_PRESENTATION_VERSION,
      scope: {
        mode: input.mode,
        ...(input.window ? { window: input.window } : {}),
        ...(input.today ? { today: input.today } : {}),
        timeZone: input.timeZone,
        ...(input.reviewItemIds?.length
          ? { reviewItemIds: [...input.reviewItemIds].sort() }
          : {}),
        ...(input.entryIds?.length
          ? { entryIds: [...input.entryIds].sort() }
          : {})
      },
      snapshotToken,
      capturedAt,
      nextCursor: next,
      completeness: {
        records: !boundedCollection && !page.hasMore,
        // Exact counts remain in the response, but a local client must not
        // subtract hidden effects unless it has this complete membership list.
        // Complete open membership (it also lets the phone evict cards closed elsewhere); a missing
        // outing map is said separately (Codex r3 on #475).
        outstandingCounts: (counts.openReviewItemIds?.length ?? 0) <= COLLECTION_LIMIT,
        completedToday: input.mode === "window" && !boundedCollection && !page.hasMore,
        partialReason: boundedCollection ? "bounded_collection" : page.hasMore ? "page" : null
      },
      outstanding: {
        globalCount: Number(counts.globalCount),
        todayCount: Number(counts.todayCount),
        openReviewItemIds: (counts.openReviewItemIds ?? []).slice(0, COLLECTION_LIMIT),
        ...(features.outingCount && counts.outingStays ? { outingStays: counts.outingStays } : {}),
        ...(features.outingCount && counts.outingStays === null ? { outingStaysOverflow: true as const } : {})
      },
      records: page.records.map(({ record }) => forClient(record, features)),
      links,
      lookup: {
        reviewItems: lookupReviewsFor(input.reviewItemIds ?? [], lookup.reviews).map((record) => forClient(record, features)),
        entries: lookupEntriesFor(input.entryIds ?? [], lookup.entries)
      }
    };
    return ReviewPresentationResponseSchema.parse(response);
  }, {
    ...options,
    deadlineAt,
    isolationLevel: "repeatable read",
    readOnly: true,
    cleanupReserveMs: 500
  });
}

async function loadCounts(
  client: pg.PoolClient, session: RequestSession, input: ReviewPresentationRequest, features: ReviewPresentationFeatures
) {
  const todayStart = input.today?.start ?? null;
  const todayEnd = input.today?.end ?? null;
  const result = await client.query<CountsRow>(
    `with open_reviews as (
       select ri.id, ri.event_id, ri.suggested_started_at, ri.suggested_stopped_at, ri.created_at
       from review_items ri
       where ri.workspace_id = $1 and ri.user_id = $2 and ri.status = 'open'
         ${visibleOpenReviewSql()}
     ), counted_reviews as (
       -- Cards for clients that ask (an outing once, PRD D19, PR 12c); every open suggestion otherwise.
       select ri.id, ri.suggested_started_at, ri.suggested_stopped_at, ri.created_at
       from review_items ri
       ${features.outingCount ? `left join activity_events ae
         on ae.id = ri.event_id and ae.workspace_id = ri.workspace_id and ae.user_id = ri.user_id` : ""}
       where ri.workspace_id = $1 and ri.user_id = $2 and ri.status = 'open'
         ${visibleOpenReviewSql()}
         ${features.outingCount ? `and not ${foldedOutingMemberSql("ri", "ae")}` : ""}
     ), unlinked_legacy as (
       select te.id, te.started_at, te.stopped_at, te.created_at
       from time_entries te
       where te.workspace_id = $1 and te.user_id = $2 and te.review_status = 'needs_review'
         and not exists (
           select 1
           from review_items ri
           join activity_events ae
             on ae.id = ri.event_id and ae.workspace_id = ri.workspace_id and ae.user_id = ri.user_id
           where ri.workspace_id = te.workspace_id and ri.user_id = te.user_id
             and ri.status = 'open' and te.created_from_event_id = ae.id
         )
     )
     select
       ((select count(*) from counted_reviews) + (select count(*) from unlinked_legacy))::int as "globalCount",
       (
         (select count(*) from counted_reviews
          where ($3::timestamptz is not null and $4::timestamptz is not null)
            and ((suggested_started_at is not null and suggested_stopped_at is not null
                  and suggested_started_at < $4::timestamptz and suggested_stopped_at > $3::timestamptz)
                 or ((suggested_started_at is null or suggested_stopped_at is null)
                     and created_at >= $3::timestamptz and created_at < $4::timestamptz)))
         +
         (select count(*) from unlinked_legacy
          where ($3::timestamptz is not null and $4::timestamptz is not null)
            and ((started_at is not null and stopped_at is not null
                  and started_at < $4::timestamptz and stopped_at > $3::timestamptz)
                 or ((started_at is null or stopped_at is null)
                     and created_at >= $3::timestamptz and created_at < $4::timestamptz)))
       )::int as "todayCount",
       (select coalesce(array_agg(id::text order by id), array[]::text[])
        from (select id from open_reviews order by id limit ${SQL_COLLECTION_LIMIT}) bounded) as "openReviewItemIds"`,
    [session.workspaceId, session.userId, todayStart, todayEnd]
  );
  const row = result.rows[0] ?? { globalCount: 0, todayCount: 0, openReviewItemIds: [] };
  if (!features.outingCount) return row;
  if (visibleOpenReviewSql()) return { ...row, outingStays: {} };
  const stays = await client.query<{ member: string; stay: string }>(OUTING_STAYS_SQL, [session.workspaceId, session.userId]);
  return { ...row, outingStays: outingStaysFromRows(stays.rows) };
}

async function loadReviewRows(client: pg.PoolClient, session: RequestSession, input: ReviewPresentationRequest) {
  const windowClause = input.mode === "window"
    ? `and (
        (ri.suggested_started_at is not null and ri.suggested_stopped_at is not null
          and ri.suggested_started_at < $3::timestamptz and ri.suggested_stopped_at > $4::timestamptz)
        or ((ri.suggested_started_at is null or ri.suggested_stopped_at is null)
          and ri.created_at >= $5::timestamptz and ri.created_at < $6::timestamptz)
      )`
    : "";
  const values = input.mode === "window"
    ? [session.workspaceId, session.userId, input.window!.end, input.window!.start, input.window!.start, input.window!.end]
    : [session.workspaceId, session.userId];
  const result = await client.query<ReviewRow>(
    `select ri.id,
            ri.event_id as "eventId",
            ri.location_segment_id as "locationSegmentId",
            ri.type,
            ri.title,
            ri.status,
            ri.suggested_category_id as "suggestedCategoryId", ri.suggested_place_id as "suggestedPlaceId",
            c.id as "categoryId", c.name as "categoryName", c.color as "categoryColor",
            pl.id as "placeId", ${placeDisplayNameSql("pl")} as "placeLabel",
            ri.suggested_started_at as "startedAt", ri.suggested_stopped_at as "stoppedAt",
            ri.confidence, ri.created_at as "createdAt",
            coalesce(st.updated_at, cs.updated_at, ri.resolved_at, ri.created_at) as "semanticRevision",
            ae.source as "eventSource", ae.event_type as "eventType",
            case when cs.metadata ->> 'qualificationReason' = 'same_place_outing'
              then jsonb_array_length(case when jsonb_typeof(cs.metadata -> 'stops') = 'array' then cs.metadata -> 'stops' else '[]'::jsonb end)
            end as "timeAwayStopCount",
            case when ae.event_type = 'commute_detected' then nullif(btrim(ae.raw_payload ->> 'routeLabel'), '') end as "routeLabel",
            case when ae.raw_payload ->> 'outingRole' in ('stay', 'in', 'out') then nullif(ae.raw_payload ->> 'outingKey', '') end as "outingKey",
            ae.raw_payload ->> 'outingRole' as "outingRole",
            case when ae.raw_payload ->> 'outingRole' in ('in', 'out') then nullif(ae.raw_payload ->> 'travelMode', '') end as "outingTravelMode",
            coalesce(ae.raw_payload ->> 'nameSource' = 'learned', false) as "learnedName",
            -- An unsaved stay's Apple venue (location v3 PR 8): the one picked, else the suggestion.
            case when st.id is not null and st.place_id is null
              then coalesce(st.venue_place_id, st.suggested_venue_place_id) end as "venuePlaceId",
            -- A block that ran into a trip (#611): the question it asks, read from its event.
            case when ri.type = '${TIMER_TRIP_CLASH_REVIEW_TYPE}' or ae.event_type = '${TIMER_TRIP_CLASH_EVENT_TYPE}'
              then ae.raw_payload end as "clashPayload",
            links.entry_ids as "canonicalEntryIds"
     from review_items ri
     left join activity_events ae
       on ae.id = ri.event_id and ae.workspace_id = ri.workspace_id and ae.user_id = ri.user_id
     left join categories c on c.id = ri.suggested_category_id and c.workspace_id = ri.workspace_id
     left join places pl on pl.id = ri.suggested_place_id and pl.workspace_id = ri.workspace_id
     left join stay_segments st on st.id = ri.location_segment_id and st.workspace_id = ri.workspace_id and st.user_id = ri.user_id
     left join commute_segments cs on cs.id = ri.location_segment_id and cs.workspace_id = ri.workspace_id and cs.user_id = ri.user_id
     left join lateral (
       select coalesce(array_agg(distinct matched.id::text), array[]::text[]) as entry_ids
       from time_entries matched
       where matched.workspace_id = ri.workspace_id and matched.user_id = ri.user_id
         and (
           matched.created_from_event_id = ri.event_id
           or matched.id = ae.resolved_time_entry_id
           or matched.id in (
             select receipt_id::uuid
             from (
               select r.result_json ->> 'entryId' as receipt_id
               from review_mutation_receipts r
               where r.workspace_id = ri.workspace_id and r.user_id = ri.user_id and r.review_item_id = ri.id
               union all
               select jsonb_array_elements_text(coalesce(r.result_json -> 'entryIds', '[]'::jsonb))
               from review_mutation_receipts r
               where r.workspace_id = ri.workspace_id and r.user_id = ri.user_id and r.review_item_id = ri.id
             ) receipt_values
             where receipt_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
           )
         )
     ) links on true
     where ri.workspace_id = $1 and ri.user_id = $2 and ri.status = 'open'
         ${visibleOpenReviewSql()}
     ${windowClause}
     order by coalesce(ri.suggested_started_at, ri.created_at) desc, ri.id desc
     limit ${SQL_COLLECTION_LIMIT}`,
    values
  );
  return result.rows;
}

async function loadLegacyRows(client: pg.PoolClient, session: RequestSession, input: ReviewPresentationRequest) {
  const windowClause = input.mode === "window"
    ? `and (
        (te.started_at is not null and te.stopped_at is not null
          and te.started_at < $3::timestamptz and te.stopped_at > $4::timestamptz)
        or ((te.started_at is null or te.stopped_at is null)
          and te.created_at >= $5::timestamptz and te.created_at < $6::timestamptz)
      )`
    : "";
  const values = input.mode === "window"
    ? [session.workspaceId, session.userId, input.window!.end, input.window!.start, input.window!.start, input.window!.end]
    : [session.workspaceId, session.userId];
  const result = await client.query<LegacyRow>(
    `select te.id, te.created_from_event_id as "eventId",
            p.id as "projectId", p.name as "projectName", p.color as "projectColor",
            cl.name as "clientName",
            coalesce(nullif(te.description, ''), c.name, 'Untitled entry') as title,
            c.id as "categoryId", c.name as "categoryName", c.color as "categoryColor",
            pl.id as "placeId", coalesce(${placeDisplayNameSql("pl")}, te.place_label) as "placeLabel",
            case
              when pl.id is not null then 'saved'
              when te.place_label is not null then 'one_time'
              else null
            end as "placeKind",
            te.started_at as "startedAt", te.stopped_at as "stoppedAt", te.confidence,
            te.updated_at as "updatedAt", te.source, te.description,
            case
              when te.stopped_at is null then 0
              else greatest(0, extract(epoch from (te.stopped_at - te.started_at)))::int
            end as "durationSeconds",
            (
              select coalesce(array_agg(t.name order by t.name), '{}')
              from time_entry_tags tet
              join tags t on t.id = tet.tag_id and t.workspace_id = te.workspace_id
              where tet.time_entry_id = te.id and tet.workspace_id = te.workspace_id
            ) as "tagNames",
            linked.id as "linkedReviewItemId"
     from time_entries te
     left join projects p on p.id = te.project_id and p.workspace_id = te.workspace_id
     left join clients cl on cl.id = p.client_id and cl.workspace_id = te.workspace_id
     left join categories c on c.id = te.category_id and c.workspace_id = te.workspace_id
     left join places pl on pl.id = te.place_id and pl.workspace_id = te.workspace_id
     left join lateral (
       select ri.id
       from review_items ri
       where ri.workspace_id = te.workspace_id and ri.user_id = te.user_id
         and ri.status = 'open' and ri.event_id = te.created_from_event_id
       limit 1
     ) linked on true
     where te.workspace_id = $1 and te.user_id = $2 and te.review_status = 'needs_review'
       and linked.id is null
     ${windowClause}
     order by coalesce(te.started_at, te.created_at) desc, te.id desc
     limit ${SQL_COLLECTION_LIMIT}`,
    values
  );
  return result.rows;
}

async function loadCompletedTodayRows(client: pg.PoolClient, session: RequestSession, input: ReviewPresentationRequest) {
  const result = await client.query<EntryRow>(
    `select te.id, te.created_from_event_id as "eventId",
            coalesce(nullif(te.description, ''), c.name, 'Untitled entry') as title,
            c.id as "categoryId", c.name as "categoryName", c.color as "categoryColor",
            pl.id as "placeId", coalesce(${placeDisplayNameSql("pl")}, te.place_label) as "placeLabel",
            te.started_at as "startedAt", te.stopped_at as "stoppedAt", te.confidence,
            te.review_status as "reviewStatus", te.updated_at as "updatedAt", te.source
     from time_entries te
     left join categories c on c.id = te.category_id and c.workspace_id = te.workspace_id
     left join places pl on pl.id = te.place_id and pl.workspace_id = te.workspace_id
     where te.workspace_id = $1 and te.user_id = $2
       and te.review_status in ('confirmed', 'accepted') and te.stopped_at is not null
       and te.started_at < $3::timestamptz and te.stopped_at > $4::timestamptz
     order by te.started_at desc, te.id desc
     limit ${SQL_COLLECTION_LIMIT}`,
    [session.workspaceId, session.userId, input.today!.end, input.today!.start]
  );
  return result.rows;
}

async function loadLookupRows(client: pg.PoolClient, session: RequestSession, input: ReviewPresentationRequest) {
  const reviewIds = input.reviewItemIds ?? [];
  const entryIds = input.entryIds ?? [];
  if (reviewIds.length > REVIEW_PRESENTATION_MAX_IDS || entryIds.length > REVIEW_PRESENTATION_MAX_IDS) {
    throw new ReviewPresentationError("presentation_unavailable", "Lookup IDs exceed the bounded request.");
  }
  // In turn, on the one client (see getReviewPresentation).
  const reviews = reviewIds.length ? await loadReviewRowsByIds(client, session, reviewIds) : [];
  const completedEntries = entryIds.length ? await loadCompletedEntriesByIds(client, session, entryIds) : [];
  const legacyEntries = entryIds.length ? await loadLegacyRowsByIds(client, session, entryIds) : [];
  return { reviews, entries: [...completedEntries, ...legacyEntries] };
}

async function loadReviewRowsByIds(client: pg.PoolClient, session: RequestSession, ids: string[]) {
  // Keep this query's selected fields intentionally identical to the read page.
  const result = await client.query<ReviewRow>(
    `select ri.id, ri.event_id as "eventId", ri.location_segment_id as "locationSegmentId", ri.type, ri.title, ri.status,
            ri.suggested_category_id as "suggestedCategoryId", ri.suggested_place_id as "suggestedPlaceId",
            c.id as "categoryId", c.name as "categoryName", c.color as "categoryColor",
            pl.id as "placeId", ${placeDisplayNameSql("pl")} as "placeLabel", ri.suggested_started_at as "startedAt", ri.suggested_stopped_at as "stoppedAt",
            ri.confidence, ri.created_at as "createdAt", coalesce(st.updated_at, cs.updated_at, ri.resolved_at, ri.created_at) as "semanticRevision",
            ae.source as "eventSource", ae.event_type as "eventType",
            case when cs.metadata ->> 'qualificationReason' = 'same_place_outing'
              then jsonb_array_length(case when jsonb_typeof(cs.metadata -> 'stops') = 'array' then cs.metadata -> 'stops' else '[]'::jsonb end)
            end as "timeAwayStopCount",
            case when ae.event_type = 'commute_detected' then nullif(btrim(ae.raw_payload ->> 'routeLabel'), '') end as "routeLabel",
            case when ae.raw_payload ->> 'outingRole' in ('stay', 'in', 'out') then nullif(ae.raw_payload ->> 'outingKey', '') end as "outingKey",
            ae.raw_payload ->> 'outingRole' as "outingRole",
            case when ae.raw_payload ->> 'outingRole' in ('in', 'out') then nullif(ae.raw_payload ->> 'travelMode', '') end as "outingTravelMode",
            coalesce(ae.raw_payload ->> 'nameSource' = 'learned', false) as "learnedName",
            -- An unsaved stay's Apple venue (location v3 PR 8): the one picked, else the suggestion.
            case when st.id is not null and st.place_id is null
              then coalesce(st.venue_place_id, st.suggested_venue_place_id) end as "venuePlaceId",
            -- A block that ran into a trip (#611): the question it asks, read from its event.
            case when ri.type = '${TIMER_TRIP_CLASH_REVIEW_TYPE}' or ae.event_type = '${TIMER_TRIP_CLASH_EVENT_TYPE}'
              then ae.raw_payload end as "clashPayload",
            links.entry_ids as "canonicalEntryIds"
     from review_items ri
     left join activity_events ae on ae.id = ri.event_id and ae.workspace_id = ri.workspace_id and ae.user_id = ri.user_id
     left join categories c on c.id = ri.suggested_category_id and c.workspace_id = ri.workspace_id
     left join places pl on pl.id = ri.suggested_place_id and pl.workspace_id = ri.workspace_id
     left join stay_segments st on st.id = ri.location_segment_id and st.workspace_id = ri.workspace_id and st.user_id = ri.user_id
     left join commute_segments cs on cs.id = ri.location_segment_id and cs.workspace_id = ri.workspace_id and cs.user_id = ri.user_id
     left join lateral (
       select coalesce(array_agg(distinct matched.id::text), array[]::text[]) as entry_ids
       from time_entries matched
       where matched.workspace_id = ri.workspace_id and matched.user_id = ri.user_id
         and (
           matched.created_from_event_id = ri.event_id
           or matched.id = ae.resolved_time_entry_id
           or matched.id in (
             select receipt_id::uuid
             from (
               select r.result_json ->> 'entryId' as receipt_id
               from review_mutation_receipts r
               where r.workspace_id = ri.workspace_id and r.user_id = ri.user_id and r.review_item_id = ri.id
               union all
               select jsonb_array_elements_text(coalesce(r.result_json -> 'entryIds', '[]'::jsonb))
               from review_mutation_receipts r
               where r.workspace_id = ri.workspace_id and r.user_id = ri.user_id and r.review_item_id = ri.id
             ) receipt_values
             where receipt_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
           )
         )
     ) links on true
     where ri.workspace_id = $1 and ri.user_id = $2 and ri.id = any($3::uuid[])
     order by ri.id`,
    [session.workspaceId, session.userId, ids]
  );
  return result.rows;
}

async function loadCompletedEntriesByIds(client: pg.PoolClient, session: RequestSession, ids: string[]) {
  const result = await client.query<EntryRow>(
    `select te.id, te.created_from_event_id as "eventId",
            coalesce(nullif(te.description, ''), c.name, 'Untitled entry') as title,
            c.id as "categoryId", c.name as "categoryName", c.color as "categoryColor",
            pl.id as "placeId", coalesce(${placeDisplayNameSql("pl")}, te.place_label) as "placeLabel",
            te.started_at as "startedAt", te.stopped_at as "stoppedAt", te.confidence,
            te.review_status as "reviewStatus", te.updated_at as "updatedAt", te.source
     from time_entries te
     left join categories c on c.id = te.category_id and c.workspace_id = te.workspace_id
     left join places pl on pl.id = te.place_id and pl.workspace_id = te.workspace_id
     where te.workspace_id = $1 and te.user_id = $2 and te.id = any($3::uuid[])
       and te.review_status in ('confirmed', 'accepted') and te.stopped_at is not null
     order by te.id`,
    [session.workspaceId, session.userId, ids]
  );
  return result.rows;
}

async function loadLegacyRowsByIds(client: pg.PoolClient, session: RequestSession, ids: string[]) {
  const result = await client.query<LegacyRow>(
    `select te.id, te.created_from_event_id as "eventId",
            p.id as "projectId", p.name as "projectName", p.color as "projectColor",
            cl.name as "clientName",
            coalesce(nullif(te.description, ''), c.name, 'Untitled entry') as title,
            c.id as "categoryId", c.name as "categoryName", c.color as "categoryColor",
            pl.id as "placeId", coalesce(${placeDisplayNameSql("pl")}, te.place_label) as "placeLabel",
            case
              when pl.id is not null then 'saved'
              when te.place_label is not null then 'one_time'
              else null
            end as "placeKind",
            te.started_at as "startedAt", te.stopped_at as "stoppedAt", te.confidence,
            te.updated_at as "updatedAt", te.source, te.description,
            case
              when te.stopped_at is null then 0
              else greatest(0, extract(epoch from (te.stopped_at - te.started_at)))::int
            end as "durationSeconds",
            (
              select coalesce(array_agg(t.name order by t.name), '{}')
              from time_entry_tags tet
              join tags t on t.id = tet.tag_id and t.workspace_id = te.workspace_id
              where tet.time_entry_id = te.id and tet.workspace_id = te.workspace_id
            ) as "tagNames",
            linked.id as "linkedReviewItemId"
     from time_entries te
     left join projects p on p.id = te.project_id and p.workspace_id = te.workspace_id
     left join clients cl on cl.id = p.client_id and cl.workspace_id = te.workspace_id
     left join categories c on c.id = te.category_id and c.workspace_id = te.workspace_id
     left join places pl on pl.id = te.place_id and pl.workspace_id = te.workspace_id
     left join lateral (
       select ri.id
       from review_items ri
       where ri.workspace_id = te.workspace_id and ri.user_id = te.user_id
         and ri.status = 'open' and ri.event_id = te.created_from_event_id
       limit 1
     ) linked on true
     where te.workspace_id = $1 and te.user_id = $2 and te.id = any($3::uuid[])
       and te.review_status = 'needs_review' and linked.id is null
     order by te.id`,
    [session.workspaceId, session.userId, ids]
  );
  return result.rows;
}

function toReviewRecord(row: ReviewRow): InternalRecord {
  const sourceKind = row.locationSegmentId ? "location_v2" : "generic" as const;
  const record: ReviewProposalPresentation = {
    kind: "review",
    reviewItemId: row.id,
    eventId: row.eventId,
    locationSegmentId: row.locationSegmentId,
    sourceKind,
    eventSource: row.eventSource,
    eventType: row.eventType,
    title: row.title,
    category: { id: row.categoryId, name: row.categoryName, color: row.categoryColor },
    place: { id: row.placeId, label: row.placeLabel },
    interval: { start: isoOrNull(row.startedAt), end: isoOrNull(row.stoppedAt) },
    confidence: row.confidence,
    status: row.status,
    createdAt: isoOrNull(row.createdAt)!,
    updatedAt: isoOrNull(row.semanticRevision) ?? isoOrNull(row.createdAt)!,
    proposalHash: row.status === "open"
      ? reviewProposalHash({
          reviewItemId: row.id, eventId: row.eventId, locationSegmentId: row.locationSegmentId,
          sourceKind, title: row.title, categoryId: row.suggestedCategoryId, placeId: row.suggestedPlaceId,
          startedAt: row.startedAt, stoppedAt: row.stoppedAt, confidence: row.confidence,
          eventSource: row.eventSource, eventType: row.eventType, semanticRevision: row.semanticRevision
        })
      : null,
    canonicalEntryIds: row.canonicalEntryIds ?? [],
    semanticRevision: isoOrNull(row.semanticRevision),
    ...(row.timeAwayStopCount == null ? {} : { timeAway: { stopCount: Number(row.timeAwayStopCount) } }),
    ...(row.routeLabel ? { routeLabel: row.routeLabel.slice(0, 200) } : {}),
    ...(row.learnedName ? { learnedName: true as const } : {}),
    ...(row.venuePlaceId && row.venuePlaceId.length <= 200 ? { venuePlaceId: row.venuePlaceId } : {}),
    ...clashFor(row),
    ...(row.outingKey && (row.outingRole === "stay" || row.outingRole === "in" || row.outingRole === "out") && row.outingKey.length <= 200
      ? { outing: { key: row.outingKey, role: row.outingRole,
          ...(row.outingTravelMode && row.outingTravelMode.length <= 40 ? { travelMode: row.outingTravelMode } : {}) } } : {})
  };
  return {
    record,
    sortAt: isoOrNull(row.startedAt) ?? isoOrNull(row.createdAt)!,
    sortKind: "review",
    recordId: row.id
  };
}

/**
 * A timer-trip clash's question (#611): the block it asks on and the trip it ran into, for clients that list every
 * clash past the bootstrap's 100 Review items (the List's dot). Only a complete payload (its overlap a number) that
 * fits the record's own schema; anything else carries no question, so one bad payload never fails a page (Codex r1
 * on #621).
 */
function clashFor(row: ReviewRow) {
  const clash = timerTripClashQuestion({ type: row.type, eventType: row.eventType, rawPayload: row.clashPayload ?? null });
  const overlap = row.clashPayload?.overlapSeconds;
  if (!clash || typeof overlap !== "number" || !Number.isFinite(overlap)) return {};
  const parsed = ReviewTimerTripClashPresentationSchema.safeParse({
    ...clash, overlapSeconds: Math.min(Math.round(clash.overlapSeconds), REVIEW_PRESENTATION_TIMER_TRIP_CLASH_MAX_OVERLAP_SECONDS)
  });
  return parsed.success ? { timerTripClash: parsed.data } : {};
}

/** Older clients parse records strictly: optional fields go only to clients that asked for them. */
function forClient<T>(record: T, features: ReviewPresentationFeatures): T {
  if (!record || typeof record !== "object") return record;
  const rest = { ...record } as T & { timeAway?: unknown; routeLabel?: unknown; outing?: unknown; learnedName?: unknown; venuePlaceId?: unknown;
    timerTripClash?: unknown };
  if (!features.timeAway) delete rest.timeAway;
  if (!features.moveRoute) delete rest.routeLabel;
  if (!features.outing) delete rest.outing;
  if (!features.learnedName) delete rest.learnedName;
  if (!features.venue) delete rest.venuePlaceId;
  if (!features.timerTripClash) delete rest.timerTripClash;
  return rest as T;
}

function toLegacyRecord(row: LegacyRow): InternalRecord {
  const record: Extract<ReviewPresentationRecord, { kind: "legacy_review_entry" }> = {
    kind: "legacy_review_entry",
    entryId: row.id,
    eventId: row.eventId,
    title: row.title,
    category: { id: row.categoryId, name: row.categoryName, color: row.categoryColor },
    place: { id: row.placeId, label: row.placeLabel },
    interval: { start: isoOrNull(row.startedAt), end: isoOrNull(row.stoppedAt) },
    confidence: row.confidence,
    status: "needs_review",
    updatedAt: isoOrNull(row.updatedAt)!,
    linkedReviewItemId: row.linkedReviewItemId,
    editor: {
      projectId: row.projectId,
      projectName: row.projectName,
      projectColor: row.projectColor,
      clientName: row.clientName,
      placeKind: row.placeKind,
      source: row.source,
      description: row.description,
      durationSeconds: Math.max(0, Number(row.durationSeconds) || 0),
      tagNames: row.tagNames ?? []
    }
  };
  return {
    record,
    sortAt: isoOrNull(row.startedAt) ?? isoOrNull(row.updatedAt)!,
    sortKind: "legacy_review_entry",
    recordId: row.id
  };
}

function toCompletedEntryRecord(row: EntryRow): InternalRecord {
  const record: CompletedTodayEntryPresentation = {
    kind: "completed_entry",
    entryId: row.id,
    eventId: row.eventId,
    title: row.title,
    category: { id: row.categoryId, name: row.categoryName, color: row.categoryColor },
    place: { id: row.placeId, label: row.placeLabel },
    interval: { start: isoOrNull(row.startedAt)!, end: isoOrNull(row.stoppedAt)! },
    confidence: row.confidence,
    reviewStatus: row.reviewStatus,
    updatedAt: isoOrNull(row.updatedAt)!,
    source: row.source
  };
  return { record, sortAt: record.interval.start, sortKind: "completed_entry", recordId: row.id };
}

function lookupReviewsFor(ids: string[], rows: ReviewRow[]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => {
    const row = byId.get(id);
    return row
      ? toReviewRecord(row).record as ReviewProposalPresentation
      : { kind: "missing_review" as const, reviewItemId: id };
  });
}

function lookupEntriesFor(ids: string[], rows: LookupEntryRow[]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => {
    const row = byId.get(id);
    if (!row) return { kind: "missing_entry" as const, entryId: id };
    return isLegacyRow(row)
      ? toLegacyRecord(row).record as LegacyReviewEntryPresentation
      : toCompletedEntryRecord(row).record as CompletedTodayEntryPresentation;
  });
}

function isLegacyRow(row: LookupEntryRow): row is LegacyRow {
  return "linkedReviewItemId" in row;
}

function linksFor(rows: ReviewRow[]) {
  const links = new Map<string, { reviewItemId: string; entryIds: string[]; status: "open" | "accepted" | "ignored" }>();
  for (const row of rows) {
    links.set(row.id, {
      reviewItemId: row.id,
      entryIds: [...new Set(row.canonicalEntryIds ?? [])],
      status: row.status
    });
  }
  return [...links.values()];
}

function scopeFor(input: ReviewPresentationRequest) {
  return createHash("sha256")
    .update(canonicalJson({
      version: REVIEW_PRESENTATION_VERSION,
      mode: input.mode,
      window: input.window ?? null,
      today: input.today ?? null,
      timeZone: input.timeZone,
      reviewItemIds: input.reviewItemIds ? [...input.reviewItemIds].sort() : null,
      entryIds: input.entryIds ? [...input.entryIds].sort() : null
    }))
    .digest("base64url");
}

function snapshotFor(
  scope: string,
  counts: CountsRow,
  records: InternalRecord[],
  lookup: { reviews: ReviewRow[]; entries: LookupEntryRow[] }
) {
  return createHash("sha256")
    .update(canonicalJson({
      scope,
      counts: {
        global: Number(counts.globalCount),
        today: Number(counts.todayCount),
        openReviewItemIds: counts.openReviewItemIds ?? [],
        ...(counts.outingStays !== undefined ? { outingStays: counts.outingStays } : {})
      },
      records: records.map(({ record }) => record),
      lookup: {
        reviews: lookup.reviews.map((row) => toReviewRecord(row).record),
        entries: lookup.entries.map((row) => isLegacyRow(row)
          ? toLegacyRecord(row).record as LegacyReviewEntryPresentation
          : toCompletedEntryRecord(row).record)
      }
    }))
    .digest("base64url");
}

function compareRecords(left: InternalRecord, right: InternalRecord) {
  if (left.sortAt !== right.sortAt) return left.sortAt > right.sortAt ? -1 : 1;
  if (left.sortKind !== right.sortKind) return left.sortKind.localeCompare(right.sortKind);
  return left.recordId === right.recordId ? 0 : left.recordId > right.recordId ? -1 : 1;
}

function pageAfter(records: InternalRecord[], cursor: Cursor | null, limit: number) {
  const after = cursor
    ? records.filter((record) => isAfterCursor(record, cursor))
    : records;
  return { records: after.slice(0, limit), hasMore: after.length > limit };
}

function isAfterCursor(record: InternalRecord, cursor: Cursor) {
  const cursorRecord: InternalRecord = {
    record: record.record,
    sortAt: cursor.sortAt,
    sortKind: cursor.sortKind,
    recordId: cursor.recordId
  };
  return compareRecords(record, cursorRecord) > 0;
}

function encodeCursor(cursor: Cursor) {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function parseCursor(value: string): Cursor {
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Cursor;
    if (
      decoded.version !== 1 ||
      typeof decoded.scope !== "string" ||
      typeof decoded.snapshot !== "string" ||
      typeof decoded.sortAt !== "string" ||
      !["review", "legacy_review_entry", "completed_entry"].includes(decoded.sortKind) ||
      typeof decoded.recordId !== "string"
    ) {
      throw new Error("invalid cursor");
    }
    return decoded;
  } catch {
    throw new ReviewPresentationError("invalid_cursor", "Review page cursor is invalid.");
  }
}
