import { DEFAULT_USER_NAME, DEFAULT_WORKSPACE_NAME } from "@dayframe/shared";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type pg from "pg";
import { z } from "zod";
import { normalizePaletteKey } from "@dayframe/shared";
import { pool, query } from "@/lib/db";
import { insertStarterActivities } from "@/lib/starter-activities-service";
import {
  AuthError,
  sessionAuthError,
  type RequestSession,
  type SessionReasonCode
} from "@/lib/session";

export const APP_SESSION_COOKIE = "dayframe_session";
export const DEFAULT_APP_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
export const MIN_APP_SESSION_TTL_SECONDS = 60;
export const MAX_APP_SESSION_TTL_SECONDS = 60 * 60 * 24 * 365;
export const APP_SESSION_TTL_SECONDS = resolveSessionTtlSeconds(
  process.env.DAYFRAME_SESSION_TTL_SECONDS
);
export const SESSION_LAST_USED_TOUCH_INTERVAL_SECONDS = 10 * 60;

export const SignupInputSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(8).max(200),
  name: z.string().trim().min(1).max(120).optional(),
  workspaceName: z.string().trim().min(1).max(120).optional()
});

export const LoginInputSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(200)
});

export type AuthPayload = {
  token: string;
  user: { id: string; email: string; name: string };
  workspace: { id: string; name: string };
  expiresAt: string;
};

export type UserRow = {
  id: string;
  email: string;
  name: string;
  passwordHash: string | null;
};

export type WorkspaceRow = {
  id: string;
  name: string;
};

type LocalSessionRow = {
  userId: string;
  workspaceId: string;
  lastUsedAt: Date | null;
  expiresAt: Date;
  revokedAt: Date | null;
  isMember: boolean;
};

export type LocalSessionResolution =
  | { reason: "session_valid"; session: RequestSession }
  | { reason: Exclude<SessionReasonCode, "session_valid"> };

export function resolveSessionTtlSeconds(value: string | undefined) {
  if (value === undefined) return DEFAULT_APP_SESSION_TTL_SECONDS;
  if (!value.trim()) {
    throw new Error("DAYFRAME_SESSION_TTL_SECONDS must be a whole number of seconds.");
  }

  const seconds = Number(value);
  if (
    !Number.isFinite(seconds) ||
    !Number.isInteger(seconds) ||
    seconds < MIN_APP_SESSION_TTL_SECONDS ||
    seconds > MAX_APP_SESSION_TTL_SECONDS
  ) {
    throw new Error(
      `DAYFRAME_SESSION_TTL_SECONDS must be a whole number between ${MIN_APP_SESSION_TTL_SECONDS} and ${MAX_APP_SESSION_TTL_SECONDS}.`
    );
  }
  return seconds;
}

export function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, passwordHash: string) {
  return bcrypt.compare(password, passwordHash);
}

export function generateSessionToken() {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashSessionToken(token: string) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: APP_SESSION_TTL_SECONDS
  };
}

export function sessionTokenFromRequest(request: Request) {
  const authorization = request.headers.get("authorization");
  if (authorization?.toLowerCase().startsWith("bearer ")) {
    return authorization.slice("bearer ".length).trim();
  }

  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;
  for (const cookie of cookieHeader.split(";")) {
    const [name, ...rest] = cookie.trim().split("=");
    if (name === APP_SESSION_COOKIE) return decodeURIComponent(rest.join("="));
  }

  return null;
}

export function expiredSessionCookieOptions() {
  return {
    ...sessionCookieOptions(),
    maxAge: 0
  };
}

export async function signupLocalAccount(input: z.input<typeof SignupInputSchema>, userAgent?: string | null) {
  const parsed = SignupInputSchema.parse(input);
  const email = normalizeEmail(parsed.email);
  const displayName = parsed.name?.trim() || email.split("@")[0] || DEFAULT_USER_NAME;
  const workspaceName = parsed.workspaceName?.trim() || DEFAULT_WORKSPACE_NAME;
  const passwordHash = await hashPassword(parsed.password);
  const client = await pool.connect();

  try {
    await client.query("begin");
    const authenticatedAt = await databaseNow(client);
    const existing = await client.query("select id from users where email = $1", [email]);
    if (existing.rowCount) {
      throw new AuthError("An account already exists for this email.", 409);
    }

    const user = await client.query<UserRow>(
      `insert into users (email, name, password_hash)
       values ($1, $2, $3)
       returning id, email, name, password_hash as "passwordHash"`,
      [email, displayName, passwordHash]
    );
    const workspace = await client.query<WorkspaceRow>(
      `insert into workspaces (name)
       values ($1)
       returning id, name`,
      [workspaceName]
    );

    await client.query(
      "insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'owner')",
      [workspace.rows[0].id, user.rows[0].id]
    );
    await seedDefaultWorkspaceData(client, workspace.rows[0].id);
    const auth = await createSession(client, user.rows[0].id, workspace.rows[0].id, userAgent, authenticatedAt);

    await client.query("commit");
    return toAuthPayload(auth.token, auth.expiresAt, user.rows[0], workspace.rows[0]);
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

export async function loginLocalAccount(input: z.input<typeof LoginInputSchema>, userAgent?: string | null) {
  const parsed = LoginInputSchema.parse(input);
  const email = normalizeEmail(parsed.email);
  // Taken before the password check: a reset since then refuses this sign-in (createSession).
  const authenticatedAt = await databaseNow();
  const user = await query<UserRow>(
    `select id, email, name, password_hash as "passwordHash"
     from users
     where email = $1`,
    [email]
  );
  const userRow = user.rows[0];
  if (!userRow?.passwordHash || !(await verifyPassword(parsed.password, userRow.passwordHash))) {
    throw new AuthError("Invalid email or password.");
  }

  const workspace = await getDefaultWorkspaceForUser(userRow.id);
  if (!workspace) throw new AuthError("No workspace membership exists for this account.");

  const auth = await createSessionInTransaction(userRow.id, workspace.id, userAgent, authenticatedAt);
  return toAuthPayload(auth.token, auth.expiresAt, userRow, workspace);
}

export async function resolveLocalSession(
  token: string | null | undefined,
  authMode: "local" | "provider" = "local"
): Promise<RequestSession> {
  const result = await inspectLocalSession(token, authMode);
  if (result.reason === "session_valid") return result.session;
  throw sessionAuthError(result.reason);
}

export async function inspectLocalSession(
  token: string | null | undefined,
  authMode: "local" | "provider" = "local"
): Promise<LocalSessionResolution> {
  if (!token) return { reason: "session_cookie_missing" };
  const tokenHash = hashSessionToken(token);
  const session = await query<LocalSessionRow>(
    `select user_id as "userId",
            workspace_id as "workspaceId",
            last_used_at as "lastUsedAt",
            expires_at as "expiresAt",
            revoked_at as "revokedAt",
            exists (
              select 1 from workspace_members m
              where m.workspace_id = auth_sessions.workspace_id and m.user_id = auth_sessions.user_id
            ) as "isMember"
     from auth_sessions
     where token_hash = $1`,
    [tokenHash]
  );
  const row = session.rows[0];
  if (!row) return { reason: "session_invalid" };
  // Someone who left the workspace has no session in it, whenever that session was made.
  if (row.revokedAt || !row.isMember) return { reason: "session_revoked" };
  if (row.expiresAt.getTime() <= Date.now()) return { reason: "session_expired" };

  if (
    !row.lastUsedAt ||
    row.lastUsedAt.getTime() <= Date.now() - SESSION_LAST_USED_TOUCH_INTERVAL_SECONDS * 1000
  ) {
    await query(
      `update auth_sessions
       set last_used_at = now()
       where token_hash = $1
         and revoked_at is null
         and expires_at > now()
         and (last_used_at is null or last_used_at < now() - ($2 * interval '1 second'))`,
      [tokenHash, SESSION_LAST_USED_TOUCH_INTERVAL_SECONDS]
    );
  }

  return {
    reason: "session_valid",
    session: {
      userId: row.userId,
      workspaceId: row.workspaceId,
      authMode,
      scopes: ["app:read", "app:write", "events:write", "time:read", "exports:read"]
    }
  };
}

export async function revokeLocalSession(token: string | null | undefined) {
  if (!token) return false;
  const result = await query<{ id: string }>(
    `update auth_sessions
     set revoked_at = now()
     where token_hash = $1 and revoked_at is null
     returning id`,
    [hashSessionToken(token)]
  );
  return Boolean(result.rows[0]);
}

export async function switchLocalSessionWorkspace(token: string | null | undefined, workspaceId: string) {
  if (!token) throw new AuthError("Login required.");
  const tokenHash = hashSessionToken(token);
  const result = await query<{ workspaceId: string }>(
    `with current_session as (
       select user_id
       from auth_sessions
       where token_hash = $1 and revoked_at is null and expires_at > now()
     ),
     allowed_workspace as (
       select wm.workspace_id
       from workspace_members wm
       join current_session cs on cs.user_id = wm.user_id
       where wm.workspace_id = $2
       for key share of wm
     )
     update auth_sessions
     set workspace_id = (select workspace_id from allowed_workspace),
         last_used_at = now()
     where token_hash = $1
       and exists (select 1 from allowed_workspace)
     returning workspace_id as "workspaceId"`,
    [tokenHash, workspaceId]
  );

  if (!result.rows[0]) throw new AuthError("Workspace is not available for this account.", 403);
  return result.rows[0];
}

/**
 * Starts a Dayframe sign-in. Call it inside a transaction: the user row's share lock is held until
 * that transaction ends, so a password reset (`endSignInsAfterPasswordChange`, which takes the
 * same row's update lock) either commits first, and this sees its fence, or waits, and then revokes
 * this session. `authenticatedAt` is the database time taken before the password was checked; a
 * reset at or after it refuses the session (UIA-317).
 */
export async function createSession(
  client: pg.PoolClient,
  userId: string,
  workspaceId: string,
  userAgent: string | null | undefined,
  authenticatedAt: Date
) {
  const signer = await client.query("select id from users where id = $1 for share", [userId]);
  if (signer.rowCount === 0) throw new AuthError("This account is not available.", 401);
  // A separate statement after the lock: it reads with a fresh snapshot, so a reset that committed
  // while this waited is seen.
  const fence = await client.query(
    "select 1 from user_session_fences where user_id = $1 and sessions_valid_after >= $2::timestamptz",
    [userId, authenticatedAt]
  );
  if (fence.rowCount) {
    throw new AuthError("Your password was just changed. Log in with the new one.", 401);
  }
  // Held until the session is saved: leaving the workspace either comes first and refuses this sign-in, or
  // waits and then ends the session it made.
  const membership = await client.query(
    "select 1 from workspace_members where workspace_id = $1 and user_id = $2 for key share",
    [workspaceId, userId]
  );
  if (!membership.rowCount) throw new AuthError("Workspace is not available for this account.", 403);
  const token = generateSessionToken();
  const expiresAt = new Date(Date.now() + APP_SESSION_TTL_SECONDS * 1000);
  await client.query(
    `insert into auth_sessions (user_id, workspace_id, token_hash, expires_at, user_agent, last_used_at)
     values ($1, $2, $3, $4, $5, now())`,
    [userId, workspaceId, hashSessionToken(token), expiresAt, userAgent ?? null]
  );

  return { token, expiresAt };
}

/**
 * After a password change: refuses every sign-in authenticated before now and revokes every
 * Dayframe session for the user, in one transaction under the user row's update lock (ordered
 * against createSession). Fails closed when the user has no Dayframe row, so a caller never
 * reports a reset as done without a fence (UIA-317).
 */
export async function endSignInsAfterPasswordChange(userId: string) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const user = await client.query("select id from users where id = $1 for update", [userId]);
    if (user.rowCount === 0) throw new AuthError("tocblocs couldn't finish the reset. Try again.", 503);
    // The time is read after the lock (clock_timestamp, not the transaction's start), and a fence
    // only ever moves forward: a slower reset that began earlier can never pull a newer one back.
    await client.query(
      `insert into user_session_fences (user_id, sessions_valid_after, updated_at)
       values ($1, clock_timestamp(), clock_timestamp())
       on conflict (user_id) do update
       set sessions_valid_after = greatest(user_session_fences.sessions_valid_after, excluded.sessions_valid_after),
           updated_at = excluded.updated_at`,
      [userId]
    );
    await client.query("update auth_sessions set revoked_at = now() where user_id = $1 and revoked_at is null", [userId]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Runs createSession in its own transaction, so its lock lasts until the session row is committed.
 */
export async function createSessionInTransaction(
  userId: string,
  workspaceId: string,
  userAgent: string | null | undefined,
  authenticatedAt: Date
) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const session = await createSession(client, userId, workspaceId, userAgent, authenticatedAt);
    await client.query("commit");
    return session;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The database's time, for `createSession`'s authenticatedAt (taken before the password check). */
export async function databaseNow(client: Pick<pg.PoolClient, "query"> = pool): Promise<Date> {
  const result = await client.query<{ at: Date }>("select now() as at");
  const at = result.rows[0]?.at;
  if (!at) throw new AuthError("tocblocs couldn't sign you in. Try again in a moment.", 503);
  return at;
}

export async function getDefaultWorkspaceForUser(userId: string) {
  const workspace = await query<WorkspaceRow>(
    `select w.id, w.name
     from workspaces w
     join workspace_members wm on wm.workspace_id = w.id
     where wm.user_id = $1
     order by case wm.role when 'owner' then 0 else 1 end, wm.created_at
     limit 1`,
    [userId]
  );
  return workspace.rows[0] ?? null;
}

export async function seedDefaultWorkspaceData(client: pg.PoolClient, workspaceId: string) {
  const clientRow = await client.query<{ id: string }>(
    `insert into clients (workspace_id, name, color)
     values ($1, 'Personal', $2)
     returning id`,
    [workspaceId, normalizePaletteKey("steel", "Personal")]
  );
  // New workspaces start with the starter activities; legacy projects get no category.
  await insertStarterActivities(client, workspaceId);
  await client.query(
    `insert into projects (workspace_id, client_id, category_id, name, color, billable)
     values ($1, $2, $3, 'General', $4, false)`,
    [workspaceId, clientRow.rows[0].id, null, normalizePaletteKey("lime", "General")]
  );
  await client.query(
    `insert into event_sources (workspace_id, source, display_name)
     values
       ($1, 'manual_app', 'Manual web app'),
       ($1, 'mobile_app', 'Mobile app'),
       ($1, 'shortcut', 'Shortcut or deep link'),
       ($1, 'geofence_specific', 'Specific geofence'),
       ($1, 'geofence_broad', 'Broad geofence'),
       ($1, 'health_sleep', 'Health sleep import'),
       ($1, 'health_workout', 'Health workout import')
     on conflict (workspace_id, source) do nothing`,
    [workspaceId]
  );
}

export function toAuthPayload(
  token: string,
  expiresAt: Date,
  user: UserRow,
  workspace: WorkspaceRow
): AuthPayload {
  return {
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name
    },
    workspace,
    expiresAt: expiresAt.toISOString()
  };
}
