import { z } from "zod";

/**
 * The iPhone time-entry outbox's stable command id (stability audit 22 Oct 2026, item 17). Every
 * Edit (PATCH) and Delete (DELETE) the outbox delivers carries the command's own `clientCommandId`
 * in this header, unchanged across retries. The server records it with the edit and answers a
 * resend of an edit it already applied as success without applying it again. Optional: a request
 * without it (web, older iPhone builds) behaves exactly as before.
 */
export const TIME_ENTRY_CLIENT_COMMAND_ID_HEADER = "X-Dayframe-Client-Command-Id";
/** "1" from an iPhone in the background: it can't start a Live Activity for this Start, so the server asks it to. */
export const LIVE_ACTIVITY_START_HEADER = "X-Dayframe-Live-Activity-Start";
export const TIME_ENTRY_CACHE_RECEIPT_HEADER = "X-Dayframe-Time-Entry-Receipt";

export const TimeEntryClientCommandIdSchema = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9:._-]+$/);
