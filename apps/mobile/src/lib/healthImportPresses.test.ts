import { expect, it } from "vitest";
import { healthImportPressCount, pressHealthImport } from "./healthImportPresses";

it("a press on a screen since closed never outlives a newer one, whichever screen made it", () => {
  const first = pressHealthImport("sleep");
  expect(first()).toBe(true);
  const reopened = pressHealthImport("sleep");
  expect(first()).toBe(false);
  expect(reopened()).toBe(true);
  expect(healthImportPressCount("sleep")).toBe(2);
});
