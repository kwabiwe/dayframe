import type { MobileAccountOwner } from "../mobileAccount";
import { readUnfinishedHistoryClearing, settleHistoryClearing } from "./store";

/**
 * The rest of a Clear history, however this iPhone learned of it: learned visits still waiting to be sent, and
 * the saved maps behind a "?". Only what was here when the readings went; tried again at the next sync until done.
 */
export async function finishLocationHistoryClearing(owner: MobileAccountOwner) {
  const clearedAt = await readUnfinishedHistoryClearing(owner);
  if (!clearedAt) return;
  const { removeQueuedLocationReadings } = await import("../api");
  await removeQueuedLocationReadings(owner, clearedAt);
  // The question and its answer stay; its map is read again from the server, which has cleared it too.
  const { clearLocationReviewEvidence } = await import("../locationReviewEvidenceCache");
  await clearLocationReviewEvidence(owner);
  await settleHistoryClearing(owner, clearedAt);
}
