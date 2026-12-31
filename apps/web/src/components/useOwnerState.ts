"use client";

import { useCallback, useState } from "react";

/**
 * An open editor or draft over one account's and workspace's data (`owner`, a `webOwnerKey`): another tab can move
 * this one to a different workspace, and what was open for the first is then closed, never saved into the second.
 */
export function useOwnerState<T>(owner: string, initial: T) {
  const [held, setHeld] = useState({ owner, value: initial });
  const set = useCallback((value: T) => setHeld({ owner, value }), [owner]);
  return [held.owner === owner ? held.value : initial, set] as const;
}
