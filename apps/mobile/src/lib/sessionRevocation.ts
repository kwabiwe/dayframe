import * as SecureStore from "expo-secure-store";
import { DAYFRAME_API_BASE } from "./config";
import { mobileJsonRequest } from "./mobile-network";

// Signing out must end the session on the server too. Its token is kept in the Keychain until the server
// says so: a sign-out made offline, or one whose request is lost, is finished at a later launch, return to
// the app or reconnection, signed in as someone else or not. Never logged and never in AsyncStorage.
const PENDING_REVOCATIONS_KEY = "dayframe.pendingSessionRevocations.v1";
const OPTIONS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
const REVOCATION_TIMEOUT_MS = 6_000;
/** Keychain items stay small: a phone never signs out this often without reaching the server. */
const MAX_PENDING = 16;

let tail: Promise<unknown> = Promise.resolve();
let delivery: Promise<void> | null = null;
/** False once this process has read an empty list, so a return to the app costs no Keychain read. */
let mayHavePending = true;

function serialised<T>(work: () => Promise<T>) {
  const result = tail.then(work, work);
  tail = result.catch(() => undefined);
  return result;
}

async function readPending(): Promise<string[]> {
  const raw = await SecureStore.getItemAsync(PENDING_REVOCATIONS_KEY, OPTIONS);
  let tokens: unknown = [];
  try { tokens = raw ? JSON.parse(raw) : []; } catch { /* Unreadable: nothing left that could be sent. */ }
  const pending = Array.isArray(tokens) ? tokens.filter((token): token is string => typeof token === "string" && Boolean(token)) : [];
  mayHavePending = pending.length > 0;
  return pending;
}

async function writePending(tokens: string[]) {
  if (tokens.length) await SecureStore.setItemAsync(PENDING_REVOCATIONS_KEY, JSON.stringify(tokens), OPTIONS);
  else await SecureStore.deleteItemAsync(PENDING_REVOCATIONS_KEY, OPTIONS);
  mayHavePending = tokens.length > 0;
}

/** Records a session to end on the server; rejects when it could not be kept. */
export function recordSessionRevocation(token: string) {
  return serialised(async () => {
    const pending = await readPending();
    if (!pending.includes(token)) await writePending([...pending, token].slice(-MAX_PENDING));
    mayHavePending = true;
  });
}

async function revoke(token: string) {
  const { response } = await mobileJsonRequest(`${DAYFRAME_API_BASE}/api/auth/logout`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }
  }, {
    // Whoever is signed in now, this answer is not about their session.
    handleAuthentication: false,
    timeoutMilliseconds: REVOCATION_TIMEOUT_MS,
    timeoutMessage: "Signing out on the server is taking too long. It will be tried again."
  });
  // 401: the server no longer knows it.
  return response.ok || response.status === 401;
}

/** Sends every recorded sign-out once; one that fails stays for the next call. Never rejects. */
export function deliverSessionRevocations(): Promise<void> {
  if (!mayHavePending) return Promise.resolve();
  delivery ??= (async () => {
    for (const token of await serialised(readPending)) {
      if (!await revoke(token)) return;
      await serialised(async () => writePending((await readPending()).filter((item) => item !== token)));
    }
  })().catch(() => undefined).finally(() => { delivery = null; });
  return delivery;
}

export function __resetSessionRevocationsForTests() {
  tail = Promise.resolve();
  delivery = null;
  mayHavePending = true;
}
