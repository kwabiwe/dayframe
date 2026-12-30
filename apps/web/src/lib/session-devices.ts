import type { PoolClient } from "pg";
import { hashSessionToken } from "./auth/local";
import { pool } from "./db";
import type { RequestSession } from "./session";

export type PushDevice = { token: string; environment: "development" | "production" };

/**
 * Saves a push token under the calling app session, checked live in the same transaction. A token moves
 * with a new sign-in, and a sign-out (which revokes the session) ends its pushes: there is no separate
 * unregister. False when the session is no longer live.
 */
export async function registerSessionDevice(
  session: RequestSession,
  sessionToken: string,
  save: (client: PoolClient, sessionId: string) => Promise<unknown>
) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const authenticated = await client.query<{ id: string }>(
      `select id from public.auth_sessions
       where token_hash = $1 and workspace_id = $2 and user_id = $3
         and revoked_at is null and expires_at > statement_timestamp()
       for share`,
      [hashSessionToken(sessionToken), session.workspaceId, session.userId]
    );
    const ownerSession = authenticated.rows[0];
    if (!ownerSession) {
      await client.query("rollback");
      return false;
    }
    await save(client, ownerSession.id);
    await client.query("commit");
    return true;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
