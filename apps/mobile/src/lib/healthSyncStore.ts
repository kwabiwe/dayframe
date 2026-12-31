import * as SQLite from "expo-sqlite";
import type { enqueueEvent, enqueueEvents } from "./api";
import { healthFingerprint, canonicalHealthJson } from "./healthFingerprint";

export type HealthCaptureOwner = {
  backendId: string;
  workspaceId: string;
  userId: string;
};
export type HealthCaptureKind = "sleep" | "workout";
export type HealthQueryContract = {
  version: 2;
  kind: HealthCaptureKind;
  mode: "delta" | "repair";
  startedAt: string;
  stoppedAt?: string;
};
export type HealthJournalSample = {
  id: string;
  sourceKey: string;
  startedAt: string;
  stoppedAt: string;
  value: Record<string, unknown>;
};
export type HealthEpisodeDraft = {
  sourceKey: string;
  sampleIds: string[];
  startedAt: string;
  stoppedAt: string;
  event: Parameters<typeof enqueueEvent>[0];
};
type EpisodeRow = {
  episode_id: string;
  source_key: string;
  sample_ids_json: string;
  started_at: string;
  stopped_at: string;
  revision: string;
  source_revision: string | null;
};
type DeliveryRow = {
  client_event_id: string;
  episode_id: string;
  payload_json: string | null;
  state: string;
  created_at: string;
  acknowledgement_json: string | null;
};
const MAX_SAMPLES_PER_OWNER = 50_000;
const MAX_UNSETTLED_DELIVERIES = 5_000;
export const HEALTH_RAW_RETENTION_DAYS = 14;
export const HEALTH_PROVENANCE_RETENTION_DAYS = 90;
let opening: Promise<SQLite.SQLiteDatabase> | undefined;
let tail: Promise<unknown> = Promise.resolve();
const handoffTails = new Map<string, Promise<unknown>>();
function serial<T>(work: () => Promise<T>) {
  const result = tail.catch(() => undefined).then(work);
  tail = result.catch(() => undefined);
  return result;
}
let choicesTail: Promise<unknown> = Promise.resolve();
/**
 * Saved Health choices, journal commits and hand-offs take turns: what is committed or queued was derived from
 * the choices saved at that moment.
 */
function inChoicesLane<T>(work: () => Promise<T>) {
  const result = choicesTail.catch(() => undefined).then(work);
  choicesTail = result.catch(() => undefined);
  return result;
}

/**
 * Saves a Health choice. Events derived from the old choices and not yet handed to the activity queue are
 * withdrawn first, so none is sent under the new ones; their samples stay, and the next capture derives them
 * again from the choices then saved. If they can't be withdrawn, the choice is not saved. `owner`: the account
 * whose choice it is; what waits for another account was made from that one's choices and stays.
 */
export function saveHealthChoice<T>(owner: HealthCaptureOwner | null, save: () => Promise<T>): Promise<T> {
  return inChoicesLane(async () => {
    if (owner) await withdrawPendingHealthDeliveries(healthOwnerKey(owner));
    return save();
  });
}

function withdrawPendingHealthDeliveries(key: string) {
  return serial(async () => {
    const db = await database();
    await db.withExclusiveTransactionAsync(async (transaction) => {
      // Not a source revision any capture computes: the episode reads as changed and is derived again. One whose
      // samples are gone (another account signed in meanwhile) can't be, so its delivery is the only copy and stays.
      await transaction.runAsync(`update health_episodes set source_revision='withdrawn' where owner_key=? and exists
        (select 1 from health_deliveries d where d.owner_key=health_episodes.owner_key
          and d.episode_id=health_episodes.episode_id and d.state='pending_handoff')
        and not exists (select 1 from json_each(health_episodes.sample_ids_json) member where not exists
          (select 1 from health_samples s where s.owner_key=health_episodes.owner_key and s.kind=health_episodes.kind
            and s.sample_id=member.value and (s.sample_json is not null or s.deleted=1)))`, key);
      await transaction.runAsync(`delete from health_deliveries where owner_key=? and state='pending_handoff' and episode_id in
        (select episode_id from health_episodes where owner_key=? and source_revision='withdrawn')`, key, key);
    });
  });
}

export function healthOwnerKey(owner: HealthCaptureOwner) {
  if (!owner.backendId || !owner.workspaceId || !owner.userId)
    throw new Error("Health capture requires a verified owner.");
  return JSON.stringify([owner.backendId, owner.workspaceId, owner.userId]);
}
async function database() {
  opening ??= SQLite.openDatabaseAsync("dayframe-health-capture-v2.db").then(
    async (db) => {
      await db.execAsync(
        "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
      );
      await db.withExclusiveTransactionAsync(async (transaction) => {
        const version = await transaction.getFirstAsync<{ user_version: number }>(
          "PRAGMA user_version",
        );
        await transaction.execAsync(`
        create table if not exists health_checkpoints (
          owner_key text not null, contract_key text not null, contract_json text not null,
          anchor text, updated_at text not null, primary key(owner_key,contract_key));
        create table if not exists health_repairs (
          owner_key text not null, days integer not null, started_at text not null, stopped_at text not null,
          sleep_complete integer not null default 0, workout_complete integer not null default 0,
          primary key(owner_key,days));
        create table if not exists health_samples (
          owner_key text not null, kind text not null, sample_id text not null, source_key text,
          started_at text, stopped_at text, sample_json text, deleted integer not null default 0,
          updated_at text not null, primary key(owner_key,kind,sample_id));
        create table if not exists health_episodes (
          owner_key text not null, kind text not null, episode_id text not null, source_key text not null,
          sample_ids_json text not null, started_at text not null, stopped_at text not null,
          revision text not null, updated_at text not null, source_revision text, primary key(owner_key,episode_id));
        create table if not exists health_deliveries (
          owner_key text not null, client_event_id text not null, episode_id text not null, revision text not null,
          payload_json text, state text not null default 'pending_handoff', created_at text not null,
          handed_off_at text, acknowledged_at text, acknowledgement_json text,
          primary key(owner_key,client_event_id));
        create table if not exists health_source_corrections (
          owner_key text not null, correction_id text not null, episode_id text not null,
          deleted_ids_json text not null, state text not null default 'needs_attention',
          created_at text not null, resolved_at text, primary key(owner_key,correction_id));
        create table if not exists health_query_runs (
          owner_key text not null, run_id text not null, kind text not null, contract_json text not null,
          started_at text not null, finished_at text not null, additions integer not null, deletions integer not null,
          usable integer not null, generated integer not null, ignored integer not null,
          checkpoint_advanced integer not null, outcome text not null, primary key(owner_key,run_id));
        create index if not exists health_sample_window on health_samples(owner_key,kind,stopped_at);
        create index if not exists health_delivery_pending on health_deliveries(owner_key,state,created_at);
        create table if not exists health_prune_runs (owner_key text primary key, pruned_at text not null);
        create index if not exists health_query_run_finished on health_query_runs(owner_key,finished_at);
        `);
        // Journals from builds before source-fact revisions have no source_revision column; their
        // episodes are adopted on the next commit without a re-send (see sourceRevisionFor).
        const episodeColumns = await transaction.getAllAsync<{ name: string }>(
          "PRAGMA table_info(health_episodes)",
        );
        if (!episodeColumns.some((column) => column.name === "source_revision"))
          await transaction.execAsync(
            "alter table health_episodes add column source_revision text",
          );
        if ((version?.user_version ?? 0) < 2) {
          // Re-handoff pre-identity queue records with their original journal
          // owner and immutable payload. Acknowledged deliveries stay settled.
          await transaction.runAsync(
            "update health_deliveries set state='pending_handoff' where state='queued'",
          );
          await transaction.execAsync("PRAGMA user_version=2");
        }
      });
      return db;
    },
  );
  return opening;
}

export async function getHealthCheckpoint(
  owner: HealthCaptureOwner,
  kind: HealthCaptureKind,
  repair?: { startedAt: string; stoppedAt: string },
) {
  const db = await database();
  const key = healthOwnerKey(owner);
  const contractKey = repair
    ? `repair:${kind}:${repair.startedAt}:${repair.stoppedAt}`
    : `delta:${kind}:v2`;
  const saved = await db.getFirstAsync<{
    contract_json: string;
    anchor: string | null;
  }>(
    "select contract_json,anchor from health_checkpoints where owner_key=? and contract_key=?",
    key,
    contractKey,
  );
  // Never copy a global legacy anchor into a different predicate or backend.
  const contract: HealthQueryContract = saved
    ? JSON.parse(saved.contract_json)
    : {
        version: 2,
        kind,
        mode: repair ? "repair" : "delta",
        startedAt:
          repair?.startedAt ??
          new Date(Date.now() - 7 * 86_400_000).toISOString(),
        ...(repair ? { stoppedAt: repair.stoppedAt } : {}),
      };
  return { contractKey, contract, anchor: saved?.anchor ?? null };
}

export async function commitHealthCapturePage(input: {
  owner: HealthCaptureOwner;
  contractKey: string;
  contract: HealthQueryContract;
  previousAnchor: string | null;
  newAnchor: string;
  runId: string;
  startedAt: string;
  additions: HealthJournalSample[];
  deletedIds: string[];
  returnedCount: number;
  ignoredCount?: number;
  complete: boolean;
  isCurrent: () => boolean | Promise<boolean>;
  derive: (samples: HealthJournalSample[]) => HealthEpisodeDraft[];
}) {
  return inChoicesLane(() => serial(async () => {
    const db = await database();
    const key = healthOwnerKey(input.owner);
    const now = new Date().toISOString();
    let generated = 0;
    await db.withExclusiveTransactionAsync(async (transaction) => {
      if (!(await input.isCurrent()))
        throw new Error("Health capture owner changed.");
      const previous = await transaction.getFirstAsync<{
        anchor: string | null;
      }>(
        "select anchor from health_checkpoints where owner_key=? and contract_key=?",
        key,
        input.contractKey,
      );
      if ((previous?.anchor ?? null) !== input.previousAnchor)
        throw new Error(
          "Health checkpoint advanced during this query; retry from its saved anchor.",
        );
      const count = await transaction.getFirstAsync<{
        samples: number;
        pending: number;
      }>(
        `select
        (select count(*) from health_samples where owner_key=?) as samples,
        (select count(*) from health_deliveries where owner_key=? and state in ('pending_handoff','queued')) as pending`,
        key,
        key,
      );
      if (
        (count?.samples ?? 0) +
          input.additions.length +
          input.deletedIds.length >
          MAX_SAMPLES_PER_OWNER ||
        (count?.pending ?? 0) >= MAX_UNSETTLED_DELIVERIES
      ) {
        throw new Error(
          "Health capture storage is full. Saved work is preserved; sync or review it before capturing more.",
        );
      }
      for (const sample of input.additions) {
        await transaction.runAsync(
          `insert into health_samples(owner_key,kind,sample_id,source_key,started_at,stopped_at,sample_json,updated_at)
          values(?,?,?,?,?,?,?,?) on conflict(owner_key,kind,sample_id) do update set
          source_key=excluded.source_key,started_at=excluded.started_at,stopped_at=excluded.stopped_at,
          sample_json=case when deleted=0 then excluded.sample_json else null end,updated_at=excluded.updated_at`,
          key,
          input.contract.kind,
          sample.id,
          sample.sourceKey,
          sample.startedAt,
          sample.stoppedAt,
          canonicalHealthJson(sample.value),
          now,
        );
      }
      const oldEpisodes = await transaction.getAllAsync<EpisodeRow>(
        "select * from health_episodes where owner_key=? and kind=?",
        key,
        input.contract.kind,
      );
      for (const id of input.deletedIds) {
        await transaction.runAsync(
          `insert into health_samples(owner_key,kind,sample_id,deleted,updated_at) values(?,?,?,1,?)
          on conflict(owner_key,kind,sample_id) do update set deleted=1,sample_json=null,updated_at=excluded.updated_at`,
          key,
          input.contract.kind,
          id,
          now,
        );
      }
      for (const episode of oldEpisodes) {
        const members: string[] = JSON.parse(episode.sample_ids_json);
        const deleted = input.deletedIds
          .filter((id) => members.includes(id))
          .sort();
        if (!deleted.length) continue;
        const correctionId = await healthFingerprint([
          key,
          episode.episode_id,
          deleted,
        ]);
        await transaction.runAsync(
          `insert or ignore into health_source_corrections(owner_key,correction_id,episode_id,deleted_ids_json,created_at)
          values(?,?,?,?,?)`,
          key,
          correctionId,
          episode.episode_id,
          JSON.stringify(deleted),
          now,
        );
      }
      const sampleRows = await transaction.getAllAsync<{
        sample_id: string;
        source_key: string;
        started_at: string;
        stopped_at: string;
        sample_json: string;
      }>(
        `select * from health_samples where owner_key=? and kind=? and deleted=0 and sample_json is not null
         order by started_at,sample_id`,
        key,
        input.contract.kind,
      );
      const journalSamples = sampleRows.map((row) => ({
        id: row.sample_id,
        sourceKey: row.source_key,
        startedAt: row.started_at,
        stoppedAt: row.stopped_at,
        value: JSON.parse(row.sample_json) as Record<string, unknown>,
      }));
      const samplesById = new Map(
        journalSamples.map((sample) => [sample.id, sample]),
      );
      const deletedIds = new Set((await transaction.getAllAsync<{ sample_id: string }>(
        "select sample_id from health_samples where owner_key=? and kind=? and deleted=1",
        key,
        input.contract.kind,
      )).map((row) => row.sample_id));
      const drafts = input.derive(journalSamples);
      for (const draft of drafts) {
        const members = [...new Set(draft.sampleIds)].sort();
        const matches = oldEpisodes
          .filter(
            (episode) =>
              episode.source_key === draft.sourceKey &&
              (JSON.parse(episode.sample_ids_json) as string[]).some((id) =>
                members.includes(id),
              ),
          )
          .sort((a, b) => a.episode_id.localeCompare(b.episode_id));
        // Retention lets samples go one by one. What is left of an episode is not a shorter episode:
        // it is revised only from all of its samples, which a repair reads again.
        const expiredMember = matches.some((episode) =>
          (JSON.parse(episode.sample_ids_json) as string[]).some(
            (id) => !samplesById.has(id) && !deletedIds.has(id),
          ),
        );
        if (expiredMember) continue;
        const episodeId =
          matches[0]?.episode_id ??
          (await healthFingerprint([
            key,
            input.contract.kind,
            draft.sourceKey,
            members[0],
          ]));
        const unresolved = await transaction.getFirstAsync<{ n: number }>(
          `select count(*) as n from health_source_corrections where owner_key=? and episode_id=?`,
          key,
          episodeId,
        );
        if (unresolved?.n) continue; // Explicit correction preserves the existing union and user-visible time.
        const sourceRevision = await healthSourceRevision(
          input.contract.kind,
          draft.sourceKey,
          members,
          samplesById,
        );
        const existing = oldEpisodes.find(
          (episode) => episode.episode_id === episodeId,
        );
        // Unchanged source facts: nothing to send, whatever the current mapping or event shape.
        // An episode journaled before source revisions is adopted when its members and window
        // are unchanged, so an upgrade never re-sends the retained journal.
        const unchanged =
          !!existing &&
          (existing.source_revision === sourceRevision ||
            (existing.source_revision == null &&
              existing.source_key === draft.sourceKey &&
              existing.sample_ids_json === JSON.stringify(members) &&
              existing.started_at === draft.startedAt &&
              existing.stopped_at === draft.stoppedAt));
        if (unchanged) {
          await transaction.runAsync(
            "update health_episodes set source_revision=?,updated_at=? where owner_key=? and episode_id=?",
            sourceRevision,
            now,
            key,
            episodeId,
          );
          continue;
        }
        const {
          localId: _legacyId,
          owner: _owner,
          requestImmediateDelivery: _immediate,
          ...base
        } = draft.event;
        const payload = {
          ...base,
          rawPayload: {
            ...base.rawPayload,
            externalSampleId: undefined,
            logicalEpisodeId: episodeId,
          },
        };
        const revision = sourceRevision;
        const clientEventId = `healthkit:${input.contract.kind}:${episodeId}:${revision}`;
        const event = {
          ...payload,
          localId: clientEventId,
          rawPayload: {
            ...payload.rawPayload,
            externalSampleId:
              input.contract.kind === "workout"
                ? base.rawPayload?.externalSampleId
                : `health-revision-${revision}`,
            episodeRevision: revision,
          },
        };
        const inserted = await transaction.runAsync(
          `insert or ignore into health_deliveries(owner_key,client_event_id,episode_id,revision,payload_json,created_at)
          values(?,?,?,?,?,?)`,
          key,
          clientEventId,
          episodeId,
          revision,
          canonicalHealthJson(event),
          now,
        );
        generated += inserted.changes;
        await transaction.runAsync(
          `insert into health_episodes(owner_key,kind,episode_id,source_key,sample_ids_json,started_at,stopped_at,revision,source_revision,updated_at)
          values(?,?,?,?,?,?,?,?,?,?) on conflict(owner_key,episode_id) do update set sample_ids_json=excluded.sample_ids_json,
          started_at=excluded.started_at,stopped_at=excluded.stopped_at,revision=excluded.revision,
          source_revision=excluded.source_revision,updated_at=excluded.updated_at`,
          key,
          input.contract.kind,
          episodeId,
          draft.sourceKey,
          JSON.stringify(members),
          draft.startedAt,
          draft.stoppedAt,
          revision,
          sourceRevision,
          now,
        );
      }
      if ((count?.pending ?? 0) + generated > MAX_UNSETTLED_DELIVERIES)
        throw new Error(
          "Health handoff capacity reached; this query was not checkpointed.",
        );
      if (!(await input.isCurrent()))
        throw new Error("Health capture owner changed.");
      await transaction.runAsync(
        `insert into health_checkpoints(owner_key,contract_key,contract_json,anchor,updated_at) values(?,?,?,?,?)
        on conflict(owner_key,contract_key) do update set anchor=excluded.anchor,updated_at=excluded.updated_at`,
        key,
        input.contractKey,
        canonicalHealthJson(input.contract),
        input.newAnchor,
        now,
      );
      if (input.contract.mode === "repair" && input.complete) {
        const column =
          input.contract.kind === "sleep"
            ? "sleep_complete"
            : "workout_complete";
        await transaction.runAsync(
          `update health_repairs set ${column}=1 where owner_key=? and started_at=? and stopped_at=?`,
          key,
          input.contract.startedAt,
          input.contract.stoppedAt!,
        );
      }
      await transaction.runAsync(
        `insert into health_query_runs(owner_key,run_id,kind,contract_json,started_at,finished_at,additions,deletions,usable,generated,ignored,checkpoint_advanced,outcome)
        values(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        key,
        input.runId,
        input.contract.kind,
        canonicalHealthJson(input.contract),
        input.startedAt,
        now,
        input.returnedCount,
        input.deletedIds.length,
        input.additions.length,
        generated,
        input.ignoredCount ?? 0,
        input.previousAnchor !== input.newAnchor ? 1 : 0,
        input.complete ? "query_completed" : "partial",
      );
      await expireHealthQueryRuns(transaction, key);
    });
    return {
      generatedCount: generated,
      deletionCount: input.deletedIds.length,
      usableSampleCount: input.additions.length,
    };
  }));
}

/**
 * An episode revision identifies its HealthKit source facts only: the member sample identities,
 * their times and source, and the native sleep stage or workout activity type. Dayframe's
 * activity mapping and the derived event's shape are deliberately excluded, so a mapping change
 * or a new build never re-sends an unchanged episode (mapping changes reach the server through
 * the explicit Health reprocess instead). A changed or added member is a new revision.
 */
async function healthSourceRevision(
  kind: HealthCaptureKind,
  sourceKey: string,
  members: string[],
  samplesById: Map<string, HealthJournalSample>,
) {
  return healthFingerprint([
    "health-source-v1",
    kind,
    sourceKey,
    members.map((id) => {
      const sample = samplesById.get(id);
      const value = sample?.value ?? {};
      const raw = (value.rawPayload ?? {}) as Record<string, unknown>;
      const source = (
        (raw.sourceRevision ?? {}) as { source?: Record<string, unknown> }
      ).source;
      return [
        id,
        sample?.sourceKey ?? null,
        sample?.startedAt ?? null,
        sample?.stoppedAt ?? null,
        kind === "sleep"
          ? (value.stage ?? null)
          : (raw.workoutActivityType ?? value.workoutType ?? null),
        source?.bundleIdentifier ?? null,
      ];
    }),
  ]);
}

export async function handoffHealthEvents(
  owner: HealthCaptureOwner,
  enqueue: typeof enqueueEvents,
  isCurrent: () => boolean | Promise<boolean>,
) {
  const key = healthOwnerKey(owner);
  const previous = handoffTails.get(key) ?? Promise.resolve();
  const result = previous
    .catch(() => undefined)
    .then(() => inChoicesLane(async () => {
      const db = await database();
      const rows = await db.getAllAsync<DeliveryRow>(
        "select * from health_deliveries where owner_key=? and state='pending_handoff' order by created_at,client_event_id limit 250",
        key,
      );
      if (rows.length === 0 || !(await isCurrent())) return { queuedCount: 0 };
      // One queue write for the whole page (stability audit 22 Oct 2026, iphone-timer-sync-8). A row
      // without its payload stops the page there, as the per-row loop did; the rows before it go.
      let payloadError: Error | null = null;
      const events: Parameters<typeof enqueueEvent>[0][] = [];
      for (const row of rows) {
        if (!row.payload_json) {
          payloadError = new Error(
            "Unacknowledged Health payload is unavailable; source repair is required.",
          );
          break;
        }
        const payload = JSON.parse(row.payload_json) as Parameters<
          typeof enqueueEvent
        >[0];
        // Explicit owner + deterministic ID make the separate outbox boundary restartable.
        events.push({
          ...payload,
          localId: row.client_event_id,
          occurredAt: new Date(String(payload.occurredAt)),
          owner: { workspaceId: owner.workspaceId, userId: owner.userId },
          healthOwner: owner,
        });
      }
      const { acceptedCount, error } = events.length
        ? await enqueue(events)
        : { acceptedCount: 0, error: undefined };
      let queuedCount = 0;
      if (acceptedCount > 0 && !(await isCurrent())) return { queuedCount };
      for (const row of rows.slice(0, acceptedCount)) {
        await serial(() =>
          db.runAsync(
            "update health_deliveries set state='queued',handed_off_at=? where owner_key=? and client_event_id=? and state='pending_handoff'",
            new Date().toISOString(),
            key,
            row.client_event_id,
          ),
        );
        queuedCount++;
      }
      if (error !== undefined) throw error;
      if (payloadError) throw payloadError;
      return { queuedCount };
    }));
  handoffTails.set(key, result);
  try {
    return await result;
  } finally {
    if (handoffTails.get(key) === result) handoffTails.delete(key);
  }
}

export async function recordHealthAcknowledgement(
  owner: HealthCaptureOwner,
  clientEventId: string,
  acknowledgement: {
    eventId: string;
    clientEventId: string;
    processingDisposition: string;
    reviewItemId?: string | null;
    timeEntryId?: string | null;
  },
) {
  if (
    !acknowledgement.eventId ||
    acknowledgement.clientEventId !== clientEventId
  )
    throw new Error("Health acknowledgement identity mismatch.");
  const db = await database();
  const result = await serial(() =>
    db.runAsync(
      `update health_deliveries set state='acknowledged',acknowledgement_json=?,acknowledged_at=?
    where owner_key=? and client_event_id=?`,
      canonicalHealthJson(acknowledgement),
      new Date().toISOString(),
      healthOwnerKey(owner),
      clientEventId,
    ),
  );
  // No journal row (discarded and then expired, or never this owner's): there is nothing left to
  // settle, so the queued event is done rather than retried forever (Codex r3 on #549).
  return result.changes > 0;
}

/**
 * Whether a journal delivery is still owed to the server (`pending_handoff` or `queued`). The activity
 * queue admits a journal-owned Health event only while this holds, checked under the queue's own lock,
 * and drops one it holds once it no longer does, so Clear's discard and a handoff holding an earlier
 * snapshot can never leave a Health body in the queue without its journal row (Codex r3 on #549).
 */
export async function isHealthDeliveryOpen(owner: HealthCaptureOwner, clientEventId: string) {
  const db = await database();
  const row = await db.getFirstAsync<{ state: string }>(
    "select state from health_deliveries where owner_key=? and client_event_id=?",
    healthOwnerKey(owner),
    clientEventId,
  );
  return row?.state === "pending_handoff" || row?.state === "queued";
}

export async function beginOrResumeHealthRepair(
  owner: HealthCaptureOwner,
  days: 7 | 14,
) {
  return serial(async () => {
    const db = await database();
    const key = healthOwnerKey(owner);
    let window: { startedAt: string; stoppedAt: string } | undefined;
    await db.withExclusiveTransactionAsync(async (transaction) => {
      const saved = await transaction.getFirstAsync<{
        started_at: string;
        stopped_at: string;
        sleep_complete: number;
        workout_complete: number;
      }>(
        "select * from health_repairs where owner_key=? and days=?",
        key,
        days,
      );
      if (saved && (!saved.sleep_complete || !saved.workout_complete)) {
        window = { startedAt: saved.started_at, stoppedAt: saved.stopped_at };
        return;
      }
      window = {
        startedAt: new Date(Date.now() - days * 86_400_000).toISOString(),
        stoppedAt: new Date().toISOString(),
      };
      await transaction.runAsync(
        `insert into health_repairs(owner_key,days,started_at,stopped_at) values(?,?,?,?)
        on conflict(owner_key,days) do update set started_at=excluded.started_at,stopped_at=excluded.stopped_at,sleep_complete=0,workout_complete=0`,
        key,
        days,
        window.startedAt,
        window.stoppedAt,
      );
    });
    return window!;
  });
}

/** Disabled import types finish only the explicit repair window, without moving an anchor. */
export async function completeSkippedHealthRepairKind(
  owner: HealthCaptureOwner,
  kind: HealthCaptureKind,
  window: { startedAt: string; stoppedAt: string },
  isCurrent: () => boolean | Promise<boolean>,
) {
  return serial(async () => {
    const db = await database();
    await db.withExclusiveTransactionAsync(async (transaction) => {
      if (!(await isCurrent()))
        throw new Error("Health capture owner changed.");
      const column = kind === "sleep" ? "sleep_complete" : "workout_complete";
      await transaction.runAsync(
        `update health_repairs set ${column}=1 where owner_key=? and started_at=? and stopped_at=?`,
        healthOwnerKey(owner),
        window.startedAt,
        window.stoppedAt,
      );
      if (!(await isCurrent()))
        throw new Error("Health capture owner changed.");
    });
  });
}

export async function getHealthJournalDiagnostics(owner: HealthCaptureOwner) {
  const db = await database();
  const key = healthOwnerKey(owner);
  const deliveries = await db.getAllAsync<{ state: string; count: number }>(
    "select state,count(*) as count from health_deliveries where owner_key=? group by state",
    key,
  );
  const runs = await db.getAllAsync<Record<string, unknown>>(
    "select kind,started_at,finished_at,additions,deletions,usable,generated,ignored,checkpoint_advanced,outcome from health_query_runs where owner_key=? order by finished_at desc limit 20",
    key,
  );
  const corrections = await db.getFirstAsync<{ count: number }>(
    "select count(*) as count from health_source_corrections where owner_key=? and state='needs_attention'",
    key,
  );
  return {
    backendId: owner.backendId,
    deliveries,
    runs,
    sourceCorrections: corrections?.count ?? 0,
    rawRetentionDays: HEALTH_RAW_RETENTION_DAYS,
    provenanceRetentionDays: HEALTH_PROVENANCE_RETENTION_DAYS,
    maxSamples: MAX_SAMPLES_PER_OWNER,
    maxUnsettledDeliveries: MAX_UNSETTLED_DELIVERIES,
  };
}

export async function recordHealthQueryFailure(input: {
  owner: HealthCaptureOwner;
  contract: HealthQueryContract;
  runId: string;
  startedAt: string;
  reason: "query_failed" | "invalid_anchor" | "storage_full";
}) {
  const db = await database();
  const key = healthOwnerKey(input.owner);
  await serial(() =>
    db.withExclusiveTransactionAsync(async (transaction) => {
      await transaction.runAsync(
        `insert or ignore into health_query_runs(owner_key,run_id,kind,contract_json,started_at,finished_at,
    additions,deletions,usable,generated,ignored,checkpoint_advanced,outcome) values(?,?,?,?,?,?,0,0,0,0,0,0,?)`,
        key,
        input.runId,
        input.contract.kind,
        canonicalHealthJson(input.contract),
        input.startedAt,
        new Date().toISOString(),
        input.reason,
      );
      await expireHealthQueryRuns(transaction, key);
    }),
  );
}

/**
 * Query-run diagnostics are written by every capture, background wakes included, which skip the
 * daily prune. Each write therefore also expires that owner's runs past provenance retention:
 * one indexed range delete (`health_query_run_finished`), so the history stays bounded however
 * rarely the app is opened.
 */
export const HEALTH_QUERY_RUN_EXPIRY_SQL =
  "delete from health_query_runs where owner_key=? and finished_at<?";
async function expireHealthQueryRuns(
  transaction: Pick<SQLite.SQLiteDatabase, "runAsync">,
  key: string,
  now = Date.now(),
) {
  await transaction.runAsync(
    HEALTH_QUERY_RUN_EXPIRY_SQL,
    key,
    new Date(now - HEALTH_PROVENANCE_RETENTION_DAYS * 86_400_000).toISOString(),
  );
}

export async function listHealthSourceCorrections(owner: HealthCaptureOwner) {
  const db = await database();
  return db.getAllAsync<{
    correctionId: string;
    episodeId: string;
    kind: HealthCaptureKind;
    startedAt: string;
    stoppedAt: string;
    createdAt: string;
  }>(
    `select c.correction_id as correctionId,c.episode_id as episodeId,e.kind,e.started_at as startedAt,e.stopped_at as stoppedAt,c.created_at as createdAt
     from health_source_corrections c join health_episodes e on e.owner_key=c.owner_key and e.episode_id=c.episode_id
     where c.owner_key=? and c.state='needs_attention' order by c.created_at limit 100`,
    healthOwnerKey(owner),
  );
}

/** An explicit decision to keep recorded time acknowledges the source notice; it writes no entry. */
export async function keepRecordedHealthTime(
  owner: HealthCaptureOwner,
  correctionId: string,
  isCurrent: () => boolean | Promise<boolean>,
) {
  const db = await database();
  return serial(async () => {
    if (!(await isCurrent())) return false;
    const result = await db.runAsync(
      `update health_source_corrections set state='keep_recorded_time',resolved_at=?
      where owner_key=? and correction_id=? and state='needs_attention'`,
      new Date().toISOString(),
      healthOwnerKey(owner),
      correctionId,
    );
    return result.changes > 0;
  });
}

/**
 * Settles queued Health events the person removed from the activity queue (Clear on events the server
 * permanently refused, or parked after repeated server errors) as `discarded`: the payload is dropped at once and the row is no longer
 * unsettled work, so prune and signed-out expiry stop protecting it and its episode (Codex r1 on #549).
 * Every unsettled row the queue removes is settled, including one still `pending_handoff` after a
 * handoff interrupted between the queue write and its bookkeeping, which the next handoff would
 * otherwise enqueue again (Codex r2 on #549); an acknowledged row is left as it is. Only events Clear
 * actually removes reach here. Runs before the queue write, so a crash in between leaves the event queued
 * and its later acknowledgement still lands (acknowledgement overwrites `discarded`), and a failure fails
 * Clear with nothing removed. The episode keeps its source revision, so the same facts are not sent
 * again, while a genuine source change is a new revision with its own delivery.
 */
export async function discardQueuedHealthDeliveries(
  items: Array<{ owner: HealthCaptureOwner; clientEventId: string }>,
) {
  if (!items.length) return 0;
  const db = await database();
  return serial(async () => {
    let changed = 0;
    const now = new Date().toISOString();
    await db.withExclusiveTransactionAsync(async (transaction) => {
      for (const item of items)
        changed += (
          await transaction.runAsync(
            `update health_deliveries set state='discarded',payload_json=null,acknowledged_at=?
            where owner_key=? and client_event_id=? and state in ('pending_handoff','queued')`,
            now,
            healthOwnerKey(item.owner),
            item.clientEventId,
          )
        ).changes;
    });
    return changed;
  });
}

/** Journal maintenance runs at most this often per owner (see `pruneAcknowledgedHealthCaptureIfDue`). */
export const HEALTH_PRUNE_INTERVAL_MS = 86_400_000;

/**
 * Expires acknowledged raw capture (14 days) and compact provenance (90 days) for one owner.
 * Every statement is linear in the journal: the protected source members (those of any
 * unacknowledged delivery or unresolved correction) are collected once per statement as a
 * non-correlated set, never re-derived per row. Unacknowledged intent is never pruned.
 */
export async function pruneAcknowledgedHealthCapture(
  owner: HealthCaptureOwner,
  now = Date.now(),
) {
  const db = await database();
  await serial(() =>
    db.withExclusiveTransactionAsync((transaction) =>
      pruneOwnerJournal(transaction, healthOwnerKey(owner), now),
    ),
  );
}

/**
 * Foreground maintenance entry point: prunes at most once per `HEALTH_PRUNE_INTERVAL_MS` per
 * owner and returns whether it ran. A background wake never calls this (health.ts), so its
 * bounded capture budget is spent on capture.
 */
export async function pruneAcknowledgedHealthCaptureIfDue(
  owner: HealthCaptureOwner,
  now = Date.now(),
) {
  const db = await database();
  const key = healthOwnerKey(owner);
  return serial(async () => {
    let ran = false;
    await db.withExclusiveTransactionAsync(async (transaction) => {
      const last = await transaction.getFirstAsync<{ pruned_at: string }>(
        "select pruned_at from health_prune_runs where owner_key=?",
        key,
      );
      const lastAt = last ? Date.parse(last.pruned_at) : Number.NaN;
      // A clock set back past the last run must not postpone maintenance until it catches up.
      if (
        Number.isFinite(lastAt) &&
        lastAt <= now &&
        now - lastAt < HEALTH_PRUNE_INTERVAL_MS
      )
        return;
      await pruneOwnerJournal(transaction, key, now);
      await transaction.runAsync(
        `insert into health_prune_runs(owner_key,pruned_at) values(?,?)
        on conflict(owner_key) do update set pruned_at=excluded.pruned_at`,
        key,
        new Date(now).toISOString(),
      );
      ran = true;
    });
    return ran;
  });
}

type PruneTransaction = Pick<SQLite.SQLiteDatabase, "runAsync">;

async function pruneOwnerJournal(
  transaction: PruneTransaction,
  key: string,
  now: number,
) {
  const rawBefore = new Date(
    now - HEALTH_RAW_RETENTION_DAYS * 86_400_000,
  ).toISOString();
  const provenanceBefore = new Date(
    now - HEALTH_PROVENANCE_RETENTION_DAYS * 86_400_000,
  ).toISOString();
  // Episodes with an unresolved correction, and episodes with any unacknowledged delivery.
  const corrected = `select c.episode_id from health_source_corrections c where c.owner_key=? and c.state='needs_attention'`;
  const unsettled = `select d.episode_id from health_deliveries d where d.owner_key=? and d.state in ('pending_handoff','queued')`;
  // Their source members, gathered once: one json_each pass over the protecting episodes only.
  const protectedSamples = `select member.value from health_episodes e,json_each(e.sample_ids_json) member
      where e.owner_key=? and member.value is not null
      and (e.episode_id in (${unsettled}) or e.episode_id in (${corrected}))`;
  await transaction.runAsync(
    `update health_samples set sample_json=null where owner_key=? and updated_at<? and sample_json is not null
      and sample_id not in (${protectedSamples})`,
    key,
    rawBefore,
    key,
    key,
    key,
  );
  await transaction.runAsync(
    `update health_deliveries set payload_json=null where owner_key=? and state='acknowledged' and acknowledged_at<?
      and payload_json is not null and episode_id not in (${corrected})`,
    key,
    rawBefore,
    key,
  );
  await transaction.runAsync(
    `delete from health_samples where owner_key=? and updated_at<? and sample_id not in (${protectedSamples})`,
    key,
    provenanceBefore,
    key,
    key,
    key,
  );
  await transaction.runAsync(
    `delete from health_deliveries where owner_key=? and state in ('acknowledged','discarded') and acknowledged_at<?
      and episode_id not in (${corrected})`,
    key,
    provenanceBefore,
    key,
  );
  await transaction.runAsync(
    "delete from health_query_runs where owner_key=? and finished_at<?",
    key,
    provenanceBefore,
  );
  await transaction.runAsync(
    "delete from health_source_corrections where owner_key=? and state!='needs_attention' and resolved_at<?",
    key,
    provenanceBefore,
  );
  await transaction.runAsync(
    `delete from health_episodes where owner_key=? and updated_at<?
      and episode_id not in (select d.episode_id from health_deliveries d where d.owner_key=?)
      and episode_id not in (${corrected})`,
    key,
    provenanceBefore,
    key,
    key,
  );
}

/** Who keeps their journal, from the session authority; `isCurrent` must hold until the deletion commits. */
export type HealthJournalKeeper = {
  keep: HealthCaptureOwner | null;
  isCurrent: () => boolean;
};

/**
 * Removes the Health journal of every account except `resolveKeep()`'s (stability audit 22 Oct 2026,
 * health-3): a signed-out or replaced account's raw samples, payloads, episodes and checkpoints are
 * otherwise never pruned, because maintenance runs only for the account capturing. The keeper is read
 * inside the journal's serial lane and rechecked before commit, so a sign-in that lands first is never
 * touched; with no signed-in account (`keep: null`) every owner is expired, and a `null` keeper (an
 * account hand-over in progress, or a session that cannot be read) defers it. Unacknowledged deliveries
 * are durable work the outbox still holds (an acknowledgement must find its row), so they, their
 * episodes and those episodes' unresolved corrections stay until that account settles them; discarded
 * and acknowledged ones go. Returns the rows deleted, or null when deferred.
 */
export async function expireInactiveHealthOwners(
  resolveKeep: () => Promise<HealthJournalKeeper | null>,
): Promise<number | null> {
  const db = await database();
  return serial(async () => {
    const keeper = await resolveKeep();
    if (!keeper || !keeper.isCurrent()) return null;
    const keepKey = keeper.keep ? healthOwnerKey(keeper.keep) : null;
    let deleted = 0;
    await db.withExclusiveTransactionAsync(async (transaction) => {
      for (const table of [
        "health_checkpoints",
        "health_repairs",
        "health_samples",
        "health_query_runs",
        "health_prune_runs",
      ])
        deleted += (
          await transaction.runAsync(
            `delete from ${table} where owner_key is not ?`,
            keepKey,
          )
        ).changes;
      deleted += (
        await transaction.runAsync(
          "delete from health_deliveries where owner_key is not ? and state in ('acknowledged','discarded')",
          keepKey,
        )
      ).changes;
      // Every delivery left for these owners is unsettled; keep the episodes they belong to.
      deleted += (
        await transaction.runAsync(
          `delete from health_episodes where owner_key is not ?
          and (owner_key,episode_id) not in (select owner_key,episode_id from health_deliveries)`,
          keepKey,
        )
      ).changes;
      deleted += (
        await transaction.runAsync(
          `delete from health_source_corrections where owner_key is not ?
          and (state!='needs_attention' or (owner_key,episode_id) not in (select owner_key,episode_id from health_episodes))`,
          keepKey,
        )
      ).changes;
      if (!keeper.isCurrent()) throw new HealthJournalKeeperChanged();
    });
    return deleted;
  }).catch((error) => {
    if (error instanceof HealthJournalKeeperChanged) return null;
    throw error;
  });
}

class HealthJournalKeeperChanged extends Error {}
