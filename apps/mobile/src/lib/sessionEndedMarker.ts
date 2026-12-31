import AsyncStorage from "@react-native-async-storage/async-storage";
import { createSerialMutationQueue } from "./location/mutationQueue";

const SESSION_ENDED_KEY = "dayframe.sessionEnded.v1";
let ended: boolean | undefined;
// Marks and removals take turns, so the last one asked for is the one that stands.
const serialise = createSerialMutationQueue();

/**
 * Written before a sign-in is deleted and removed once an account is signed in again. The location teardown
 * that follows can be cut short with the process: a later background launch reads this and captures nothing.
 * Never throws: signing out goes on, and its own teardown still runs.
 */
export async function markSessionEnded() {
  ended = true;
  await serialise(async () => {
    ended = true;
    await AsyncStorage.setItem(SESSION_ENDED_KEY, "1");
  }).catch(() => undefined);
  // iOS restores this monitoring at a relaunch before JavaScript runs, unless it was stopped.
  await import("../../modules/dayframe-location-visits").then((native) => native.stopMonitoring()).catch(() => undefined);
}

/** If it can't be removed, capture stays off until the next signed-in load tries again. */
export async function clearSessionEnded() {
  if (ended === false) return;
  await serialise(async () => {
    await AsyncStorage.removeItem(SESSION_ENDED_KEY);
    ended = false;
  }).catch(() => undefined);
}

/** Kept outside the Keychain, which capture never needs. False when it can't be read: that is not a sign-out. */
export async function hasSessionEnded() {
  if (ended === undefined) {
    try {
      const stored = await AsyncStorage.getItem(SESSION_ENDED_KEY) === "1";
      // A sign-out or sign-in that happened during the read knows better.
      ended ??= stored;
    } catch {
      return isSessionEnding();
    }
  }
  return ended;
}

/** For the last moment before capture starts: a sign-out under way in this process already counts. */
export function isSessionEnding() {
  return ended === true;
}

export function resetSessionEndedForTesting() {
  ended = undefined;
}
