// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string }) => createElement("a", { href, ...props }, children)
}));

const { AuthForm } = await import("./AuthForm");
const { PasswordResetForm, readPasswordLink } = await import("./PasswordResetForm");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Forgot password and sign-up (UIA-317, UIA-318)", () => {
  it("offers Forgot password only with hosted sign-in, and only on Log in", () => {
    const { unmount } = render(<AuthForm mode="login" />);
    expect(screen.queryByRole("button", { name: "Forgot password?" })).toBeNull();
    unmount();
    render(<AuthForm allowPasswordReset mode="signup" />);
    expect(screen.queryByRole("button", { name: "Forgot password?" })).toBeNull();
  });

  it("sends the reset email and shows the same neutral reply for any address", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, message: "If an account uses that email, a reset link is on its way. Check your email." }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthForm allowPasswordReset mode="login" />);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "someone@example.invalid" } });
    fireEvent.click(screen.getByRole("button", { name: "Forgot password?" }));
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("someone@example.invalid");
    // Focus moves to the new card's heading, not the page body (Codex r1).
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Forgot your password?" }));
    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Check your email"));
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/password-reset", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ email: "someone@example.invalid" })
    }));
    fireEvent.click(screen.getByRole("button", { name: "Back to Log in" }));
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Welcome back" }));
  });

  it("creates an account without a Workspace field and states the 8-character rule", () => {
    render(<AuthForm mode="signup" />);
    expect(screen.queryByLabelText("Workspace")).toBeNull();
    const password = screen.getByLabelText("Password");
    expect(password.getAttribute("aria-describedby")).toBe("auth-password-hint");
    expect(document.getElementById("auth-password-hint")?.textContent).toBe("At least 8 characters.");
  });

  it("keeps the form and the link when the server is throttling (Codex r7)", async () => {
    window.history.replaceState(null, "", "/reset-password#access_token=a&refresh_token=r&type=recovery");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "Too many tries just now. Wait a minute, then try again." }), { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(PasswordResetForm));
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "a new password" } });
    fireEvent.click(screen.getByRole("button", { name: "Save new password" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Too many tries"));
    // Still the form, so the same link can be tried again.
    expect((screen.getByRole("button", { name: "Save new password" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Save new password" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toMatchObject({ accessToken: "a", refreshToken: "r" });
  });

  it("sets the first password using the verified invitation session", async () => {
    window.history.replaceState(null, "", "/reset-password#access_token=a&refresh_token=r&type=invite");
    const send = vi.fn(async () => new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal("fetch", send);
    render(<PasswordResetForm />);
    expect(screen.getByRole("heading", { name: "You’re invited" })).toBeTruthy();
    expect(window.location.hash).toBe("");
    fireEvent.change(screen.getByLabelText("Create a password"), { target: { value: "a first password" } });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Password set" })).toBe(document.activeElement));
    expect(send).toHaveBeenCalledWith("/api/auth/password-reset/complete", expect.objectContaining({
      body: JSON.stringify({ accessToken: "a", refreshToken: "r", password: "a first password" })
    }));
  });

  it("accepts only invitation and recovery sessions with both tokens", () => {
    expect(readPasswordLink("#access_token=a&refresh_token=r&type=recovery")).toEqual({ type: "recovery", accessToken: "a", refreshToken: "r" });
    expect(readPasswordLink("#access_token=a&type=invite")).toBeNull();
    expect(readPasswordLink("#access_token=a&refresh_token=r&type=signup")).toBeNull();
    expect(readPasswordLink("#error=access_denied&error_description=expired")).toBeNull();
    expect(readPasswordLink("")).toBeNull();
  });
});
