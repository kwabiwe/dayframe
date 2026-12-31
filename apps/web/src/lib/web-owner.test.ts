import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetTabOwnerForTests, setTabOwner, withTabOwner } from "./web-owner";

const ownerOf = (init?: RequestInit) => new Headers(withTabOwner(init)?.headers).get("x-dayframe-web-owner");

describe("the account a tab belongs to", () => {
  beforeEach(() => resetTabOwnerForTests());

  it("is named on every change, never on a read, and never over one the caller named", () => {
    expect(ownerOf({ method: "POST" })).toBeNull();
    setTabOwner({ userId: "a", workspaceId: "1" });
    expect(ownerOf({ method: "POST", headers: { "Content-Type": "application/json" } })).toBe("a:1");
    expect(withTabOwner({ method: "PATCH", headers: { "Content-Type": "application/json" } })?.headers)
      .toMatchObject({ "Content-Type": "application/json" });
    expect(ownerOf({ method: "DELETE", headers: new Headers({ "X-Other": "1" }) })).toBe("a:1");
    expect(ownerOf({ method: "POST", headers: { "X-Dayframe-Web-Owner": "a:0" } })).toBe("a:0");
    expect(ownerOf({ method: "GET" })).toBeNull();
    expect(ownerOf()).toBeNull();
  });

  it("follows a workspace switch, and starts the page again for another person", () => {
    const reload = vi.fn();
    setTabOwner({ userId: "a", workspaceId: "1" }, reload);
    setTabOwner({ userId: "a", workspaceId: "2" }, reload);
    expect(ownerOf({ method: "POST" })).toBe("a:2");
    setTabOwner({ userId: "b", workspaceId: "3" }, reload);
    setTabOwner({ userId: "b", workspaceId: "3" }, reload);
    expect(reload).toHaveBeenCalledOnce();
    // Until the page is back, what was typed here can only go to the first person's account.
    expect(ownerOf({ method: "POST" })).toBe("a:2");
  });
});
