import type { HealthImportPreferenceKey } from "@dayframe/shared";

// For the whole app, not one screen: Settings can be left and opened again while an earlier press still saves.
const presses = new Map<HealthImportPreferenceKey, number>();

export function healthImportPressCount(type: HealthImportPreferenceKey) {
  return presses.get(type) ?? 0;
}

/** One number per switch press: an earlier press that finishes late never replaces a newer choice. */
export function pressHealthImport(type: HealthImportPreferenceKey) {
  const press = healthImportPressCount(type) + 1;
  presses.set(type, press);
  return () => presses.get(type) === press;
}
