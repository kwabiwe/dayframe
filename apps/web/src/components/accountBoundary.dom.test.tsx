// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/tags" }));
vi.mock("./AppShell", () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }));

const { AccountBoundary } = await import("./AccountBoundary");
const { resetTabOwnerForTests, setTabOwner, withTabOwner } = await import("@/lib/web-owner");

afterEach(() => { cleanup(); resetTabOwnerForTests(); });

it("gives the tab the account its page was drawn for, before any data loads", () => {
  render(<AccountBoundary owner={{ userId: "a", workspaceId: "1" }}><p>Tags</p></AccountBoundary>);
  expect(new Headers(withTabOwner({ method: "POST" })?.headers).get("x-dayframe-web-owner")).toBe("a:1");
  // Another person's data arriving first starts the page again instead of adopting what was typed.
  const reload = vi.fn();
  setTabOwner({ userId: "b", workspaceId: "2" }, reload);
  expect(reload).toHaveBeenCalledOnce();
  expect(new Headers(withTabOwner({ method: "POST" })?.headers).get("x-dayframe-web-owner")).toBe("a:1");
});
