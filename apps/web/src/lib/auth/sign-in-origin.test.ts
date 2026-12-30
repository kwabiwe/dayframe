import { describe, expect, it } from "vitest";
import { signInRequestRefused } from "./sign-in-origin";

const request = (headers: Record<string, string>) => new Request("https://tocblocs.test/api/auth/login", { method: "POST", headers, body: "{}" });

describe("signInRequestRefused", () => {
  it("accepts this site and the iPhone app, which sends no Origin", () => {
    expect(signInRequestRefused(request({ "content-type": "application/json" }))).toBe(false);
    expect(signInRequestRefused(request({ "content-type": "application/json; charset=utf-8", origin: "https://tocblocs.test" }))).toBe(false);
    expect(signInRequestRefused(request({ "content-type": "application/json", origin: "https://custom.test", host: "custom.test" }))).toBe(false);
  });

  it("refuses a form or a script from another site", () => {
    expect(signInRequestRefused(request({ "content-type": "text/plain" }))).toBe(true);
    expect(signInRequestRefused(request({ "content-type": "application/json", origin: "https://other.test" }))).toBe(true);
    expect(signInRequestRefused(request({ "content-type": "application/json", origin: "null" }))).toBe(true);
    expect(signInRequestRefused(request({ "content-type": "application/json", "sec-fetch-site": "cross-site" }))).toBe(true);
  });
});
