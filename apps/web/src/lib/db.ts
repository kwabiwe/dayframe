import pg from "pg";
import { DEFAULT_DATABASE_URL } from "./constants";

const { Pool } = pg;

const globalForPg = globalThis as unknown as {
  dayframePool?: pg.Pool;
};

export const pool =
  globalForPg.dayframePool ??
  new Pool({
    connectionString: process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 1_500
  });

if (process.env.NODE_ENV !== "production") {
  globalForPg.dayframePool = pool;
}

/**
 * A connection the pooler or Postgres ends (maintenance, a network reset, an idle socket dropped while
 * the instance was suspended) is reported as an `error` event outside any awaited promise. With no
 * listener, Node throws it and the whole function instance crashes with every request on it (stability
 * audit 22 Oct 2026, SERVER-2; production logged "Connection terminated unexpectedly" on 20 Oct). The
 * pool and every client it creates get a listener for their whole life, checked out or idle; the query
 * that was running still rejects normally, and pg-pool drops the broken client on release.
 */
export function observeDatabaseErrors(target: pg.Pool) {
  const observed = target as pg.Pool & { dayframeErrorsObserved?: boolean };
  if (observed.dayframeErrorsObserved) return;
  observed.dayframeErrorsObserved = true;
  target.on("error", (error) => logDroppedConnection("idle", error));
  target.on("connect", (client) => {
    client.on("error", (error) => logDroppedConnection("client", error));
  });
}

function logDroppedConnection(state: "idle" | "client", error: unknown) {
  // The code and message only: never a query, its parameters or a connection string.
  const candidate = error as { code?: string; message?: string } | null;
  console.error(`[db] ${state} connection error`, candidate?.code ?? "", candidate?.message?.slice(0, 120) ?? "");
}

// Isolated measurement Previews only. Count PostgreSQL response frames through
// ReadyForQuery (one query round trip). Never inspect SQL, fields or identifiers.
export function observePreviewTraffic(target: pg.Pool) {
  if (process.env.VERCEL_ENV !== "preview" || process.env.DAYFRAME_MEASURE_HOSTING !== "1") return;
  target.on("connect", (client) => {
    const connection = (client as unknown as { connection?: NodeJS.EventEmitter }).connection;
    let bytes = 0;
    connection?.on("message", ({ name, length }: { name: string; length: number }) => {
      bytes += length + 1;
      if (name === "readyForQuery") {
        console.info(`df-pg-v1 ${bytes}`);
        bytes = 0;
      }
    });
  });
}

observeDatabaseErrors(pool);
observePreviewTraffic(pool);

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = []
) {
  return pool.query<T>(text, params);
}

export function isUndefinedColumnError(error: unknown, columnName?: string) {
  const candidate = error as { code?: string; message?: string } | null;
  if (candidate?.code !== "42703") return false;
  return columnName ? candidate.message?.includes(columnName) === true : true;
}

export function isUndefinedTableError(error: unknown, tableName?: string) {
  const candidate = error as { code?: string; message?: string } | null;
  if (candidate?.code !== "42P01") return false;
  return tableName ? candidate.message?.includes(tableName) === true : true;
}

export function isInvalidConflictTargetError(error: unknown) {
  const candidate = error as { code?: string } | null;
  return candidate?.code === "42P10";
}

export function isInvalidTextRepresentationError(error: unknown, typeName?: string) {
  const candidate = error as { code?: string; message?: string } | null;
  if (candidate?.code !== "22P02") return false;
  return typeName ? candidate.message?.includes(`type ${typeName}`) === true : true;
}

export function isInsufficientPrivilegeError(error: unknown) {
  const candidate = error as { code?: string } | null;
  return candidate?.code === "42501";
}

export function isForeignKeyViolationError(error: unknown, constraintName?: string) {
  const candidate = error as { code?: string; constraint?: string; message?: string } | null;
  if (candidate?.code !== "23503") return false;
  if (!constraintName) return true;
  return candidate.constraint === constraintName || candidate.message?.includes(constraintName) === true;
}

export function isUniqueViolationError(error: unknown, constraintName?: string) {
  const candidate = error as { code?: string; constraint?: string; message?: string } | null;
  if (candidate?.code !== "23505") return false;
  if (!constraintName) return true;
  return candidate.constraint === constraintName || candidate.message?.includes(constraintName) === true;
}

export function isCheckViolationError(error: unknown, constraintName?: string) {
  const candidate = error as { code?: string; constraint?: string; message?: string } | null;
  if (candidate?.code !== "23514") return false;
  if (!constraintName) return true;
  return candidate.constraint === constraintName || candidate.message?.includes(constraintName) === true;
}

export function isNotNullViolationError(error: unknown, columnName?: string) {
  const candidate = error as { code?: string; column?: string; message?: string } | null;
  if (candidate?.code !== "23502") return false;
  if (!columnName) return true;
  return candidate.column === columnName || candidate.message?.includes(columnName) === true;
}

export function isLockNotAvailableError(error: unknown) {
  const candidate = error as { code?: string } | null;
  return candidate?.code === "55P03";
}

export function isQueryCancelledError(error: unknown) {
  const candidate = error as { code?: string } | null;
  return candidate?.code === "57014";
}

/** 57014 also includes explicit query cancellation; callers must not infer a lock. */
export const isStatementTimeoutError = isQueryCancelledError;

export class MissingRequiredColumnError extends Error {
  tableName: string;
  columnName: string;
  migrationHint: string;

  constructor(tableName: string, columnName: string, migrationHint: string, cause?: unknown) {
    super(`Database schema is missing ${tableName}.${columnName}. Run ${migrationHint} before using this feature.`);
    this.name = "MissingRequiredColumnError";
    this.tableName = tableName;
    this.columnName = columnName;
    this.migrationHint = migrationHint;
    if (cause) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

export function missingRequiredColumnError(
  tableName: string,
  columnName: string,
  migrationHint: string,
  cause?: unknown
) {
  return new MissingRequiredColumnError(tableName, columnName, migrationHint, cause);
}

export function isMissingRequiredColumnError(error: unknown): error is MissingRequiredColumnError {
  return error instanceof MissingRequiredColumnError;
}

export class DatabaseReadinessError extends Error {
  objectName: string;
  migrationHint: string;

  constructor(message: string, objectName: string, migrationHint: string, cause?: unknown) {
    super(message);
    this.name = "DatabaseReadinessError";
    this.objectName = objectName;
    this.migrationHint = migrationHint;
    if (cause) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

export function databaseReadinessError(
  message: string,
  objectName: string,
  migrationHint: string,
  cause?: unknown
) {
  return new DatabaseReadinessError(message, objectName, migrationHint, cause);
}

export function isDatabaseReadinessError(error: unknown): error is DatabaseReadinessError {
  return error instanceof DatabaseReadinessError;
}

export class DatabasePayloadError extends Error {
  eventType: string;

  constructor(message: string, eventType: string, cause?: unknown) {
    super(message);
    this.name = "DatabasePayloadError";
    this.eventType = eventType;
    if (cause) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

export function databasePayloadError(message: string, eventType: string, cause?: unknown) {
  return new DatabasePayloadError(message, eventType, cause);
}

export function isDatabasePayloadError(error: unknown): error is DatabasePayloadError {
  return error instanceof DatabasePayloadError;
}

type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;

export async function hasTableColumn(
  client: Queryable,
  tableName: string,
  columnName: string,
  schemaName = "public"
) {
  const result = await client.query<{ exists: boolean }>(
    `select exists (
       select 1
       from information_schema.columns
       where table_schema = $1
         and table_name = $2
         and column_name = $3
     ) as "exists"`,
    [schemaName, tableName, columnName]
  );
  return Boolean(result.rows[0]?.exists);
}
