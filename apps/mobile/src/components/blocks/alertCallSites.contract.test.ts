import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * UIA-005 guard: destructive confirmations use `BlocksConfirmSheet` and notices use `BlocksToast`.
 * A system `Alert.alert` stays only for a hard failure the person must read (a save, start, stop or
 * delete that did not happen on this iPhone, a refresh or permission that failed) and for the few
 * notices listed as follow-ups below. A new call site fails this test until it is justified here.
 * Each entry is the call's first argument (its title) as written, in source order.
 */
const ALLOWED_ALERTS: Record<string, string[]> = {
  "app/action/[verb].tsx": [
    '"Block not started"' // a Shortcut Start could not be saved (signed out, or storage)
  ],
  "app/place-editor.tsx": [
    '"Places"', // load failed (with Back)
    '"Current location"', // follow-up: location permission guidance
    '"Current location"', // current location failed
    '"Places"', // follow-up: form validation (move inline)
    '"Places"', // save failed
    '"Places"' // delete or archive failed
  ],
  "app/places.tsx": [
    // Load failed is the in-page Blocks state with Try again (staging feedback B2), not an alert.
    '"Places"' // ignore or forget failed (one call site since Codex r11 on #508)
  ],
  "app/settings.tsx": [
    '"Unable to refresh Settings"',
    '"Apple Health"', // mapping save failed (the one Health mapping writer)
    '"Tracking notice"', // switch not saved
    '"Evening reminder"', // change failed
    '"Log trips automatically"', // switch not saved (PRD D19, A4)
    '"Your day"', // goal not saved
    '"Activities"', // restore failed
    '"Activities"', // pin failed
    '"Location suggestions"', // enable failed
    '"Location evidence"', // delete failed
    '"Apple Health"', // permission request failed
    '"Apple Health"', // sync failed
    '"Apple Health"', // preference save failed
    '"Apple Health"', // debug export failed
    '"Apple Health"', // follow-up: sleep permission guidance
    '"Apple Health"', // permission request failed
    '"Couldn\'t sign out"'
  ],
  "src/components/calendar/useCalendarCheckAnswers.ts": [
    '"Calendar"', // an answer to a "?" was not saved on this iPhone (location v4 step 14 part 3b)
    '"Calendar"', // a waiting answer's record couldn't be let go, so the answer was given up (Codex r10 on #610)
    '"Calendar"' // an answer couldn't be registered behind a queued correction on this iPhone (Codex r7 on #610)
  ],
  "src/components/calendar/useAnswersAfterCorrections.ts": [
    '"Calendar"' // the recovery runner gave a waiting answer up on return to the front (Codex r11 on #610)
  ],
  "src/components/DayframeDashboard.tsx": [
    '"Unable to refresh tocblocs"',
    '"Block not stopped"', // a Stop link could not be saved on this iPhone
    '"Block not split"', // a running block's split could not be saved on this iPhone (owner 28 Oct 2026)
    '"Unable to add time"',
    '"Block already added"', // the draft changed after an earlier try was saved
    '"Time not added"',
    '"Block not started"',
    '"Block not started"',
    '"Block not saved"', // Calendar drag could not be saved on this iPhone
    "errorTitle",
    '"Change not saved"',
    '"Block not stopped"',
    '"Stop needs attention"',
    'entries.length > 1 ? "Blocks not deleted" : "Block not deleted"',
    'currentIds.length > 1 ? "Blocks not deleted" : "Block not deleted"'
  ]
};

const mobileRoot = fileURLToPath(new URL("../../../", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

function alertTitles(source: string) {
  return [...source.matchAll(/Alert\.alert\(\s*([^\n,]+?),/g)].map((match) => match[1].trim());
}

describe("system alerts (UIA-005)", () => {
  it("are left only at the listed call sites", () => {
    const found: Record<string, string[]> = {};
    for (const file of [...sourceFiles(join(mobileRoot, "app")), ...sourceFiles(join(mobileRoot, "src"))]) {
      const titles = alertTitles(readFileSync(file, "utf8"));
      if (titles.length) found[relative(mobileRoot, file)] = titles;
    }
    expect(found).toEqual(ALLOWED_ALERTS);
  });

  it("never asks a destructive question with a system alert", () => {
    for (const file of [...sourceFiles(join(mobileRoot, "app")), ...sourceFiles(join(mobileRoot, "src"))]) {
      expect(readFileSync(file, "utf8"), relative(mobileRoot, file)).not.toMatch(/style:\s*"destructive"/);
    }
  });
});
