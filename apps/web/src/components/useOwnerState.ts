"use client";

import { useCallback, useState } from "react";

/**
 * An open editor or draft over one account's and workspace's data (`owner`, a `webOwnerKey`): another tab can move
 * this one to a different workspace, and what was open for the first is then closed, never saved into the second.
 * A setter kept by work still under way for an earlier owner does nothing, also once that owner is shown again.
 */
export function useOwnerState<T>(owner: string, initial: T) {
  const [held, setHeld] = useState({ owner, turn: 0, value: initial });
  if (held.owner !== owner) setHeld({ owner, turn: held.turn + 1, value: initial });
  const { turn } = held;
  const set = useCallback((value: T) => setHeld((current) => (
    current.turn === turn && current.owner === owner ? { ...current, value } : current
  )), [owner, turn]);
  return [held.owner === owner ? held.value : initial, set] as const;
}
