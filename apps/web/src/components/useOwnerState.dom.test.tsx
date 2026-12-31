// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { useOwnerState } from "./useOwnerState";

afterEach(() => cleanup());

it("closes on another owner, and an earlier owner's setter changes nothing, also once that owner is back", () => {
  const { result, rerender } = renderHook(({ owner }) => useOwnerState<string | null>(owner, null), { initialProps: { owner: "a" } });
  const setA = result.current[1];
  act(() => setA("a's block"));
  expect(result.current[0]).toBe("a's block");

  rerender({ owner: "b" });
  expect(result.current[0]).toBeNull();
  act(() => result.current[1]("b's block"));
  act(() => setA(null));
  expect(result.current[0]).toBe("b's block");

  rerender({ owner: "a" });
  expect(result.current[0]).toBeNull();
  act(() => setA("late"));
  expect(result.current[0]).toBeNull();
  act(() => result.current[1]("a again"));
  expect(result.current[0]).toBe("a again");
});
