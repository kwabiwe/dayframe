"use client";

import Link from "next/link";
import { Eye, EyeOff } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, Field, IconButton } from "@/components/ui/Primitives";
import { AuthCardMotion } from "@/components/AuthCardMotion";

type PasswordLink = { type: "invite" | "recovery"; accessToken: string; refreshToken: string };
type Status = "ready" | "saving" | "done" | "invalid";

/** The fragment type selects the wording. Supabase validates the session on submission. */
export function readPasswordLink(hash: string): PasswordLink | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const accessToken = params.get("access_token");
  const refreshToken = params.get("refresh_token");
  const type = params.get("type");
  if ((type !== "invite" && type !== "recovery") || !accessToken || !refreshToken) return null;
  return { type, accessToken, refreshToken };
}

/** Set a password from an invitation or a recovery email. */
export function PasswordResetForm({signedIn = false}: {signedIn?: boolean} = {}) {
  const [bare] = useState(() => typeof window !== "undefined" && !window.location.hash);
  // PasswordResetClient mounts this form only in the browser.
  const [tokens, setTokens] = useState(() =>
    typeof window === "undefined" ? null : readPasswordLink(window.location.hash));
  const [invited] = useState(tokens?.type === "invite");
  const [status, setStatus] = useState<Status>(tokens ? "ready" : "invalid");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // The tokens never stay in the address bar or history.
    if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
  }, []);
  // When the form gives way to the outcome (changed, or the link no longer works), focus moves to
  // the heading and the outcome is announced; AuthCardMotion fades the outcome in and resizes the card.
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (status === "done" || status === "invalid") headingRef.current?.focus();
  }, [status]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!tokens || status === "saving") return;
    if (password.length < 8) {
      setError("Use at least 8 characters.");
      return;
    }
    setStatus("saving");
    setError(null);
    try {
      const response = await fetch("/api/auth/password-reset/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, password })
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        setError(payload.error ?? "tocblocs couldn't change the password. Try again.");
        setStatus(response.status === 400 && /expired|used/i.test(payload.error ?? "") ? "invalid" : "ready");
        return;
      }
      setTokens(null);
      setStatus("done");
    } catch {
      setError("tocblocs couldn't change the password. Check your connection and try again.");
      setStatus("ready");
    }
  }

  if (bare) return <div className="auth-card-head">
    <h1>{signedIn ? "You’re signed in" : "Forgot your password?"}</h1>
    <p>{signedIn ? "You can change your password in Account settings." : "Request a link to choose a new password."}</p>
    <Link className="account-action" href={signedIn ? "/settings" : "/login?reset=1"}>{signedIn ? "Go to Account settings" : "Request reset link"}</Link>
    <Link className="auth-switch" href={signedIn ? "/" : "/login"}>{signedIn ? "Back to Today" : "Back to log in"}</Link>
  </div>;
  return (
    <AuthCardMotion view={status === "done" || status === "invalid" ? status : "form"}>
    <section className="auth-card-view">
      <div className="auth-card-head">
        <h1 ref={headingRef} tabIndex={-1}>{status === "done"
          ? (invited ? "Password set" : "Password changed")
          : status === "invalid" ? "This link has expired" : (invited ? "You’re invited" : "Set a new password")}</h1>
        <p aria-live="polite">
          {status === "done"
            ? (invited ? "Log in with your email and new password to open tocblocs." : "You're signed out everywhere. Log in with your new password, on the web and on your iPhone.")
            : status === "invalid"
              ? "This link has expired or was already used. Request a new invitation or use Forgot password from Log in."
              : invited ? "Create a password to start tracking your time." : "Choose a new password for your tocblocs account."}
        </p>
      </div>
      {status === "ready" || status === "saving" ? (
        <form className="auth-card-form" onSubmit={submit} aria-busy={status === "saving"}>
          <Field htmlFor="reset-password" label={invited ? "Create a password" : "New password"}>
            <span className="ui-compound-control auth-password-field">
              <input
                aria-describedby="reset-password-hint"
                autoComplete="new-password"
                className="ui-control"
                disabled={status === "saving"}
                id="reset-password"
                minLength={8}
                name="password"
                onChange={(event) => setPassword(event.target.value)}
                required
                type={showPassword ? "text" : "password"}
                value={password}
              />
              <IconButton
                label={showPassword ? "Hide password" : "Show password"}
                disabled={status === "saving"}
                onClick={() => setShowPassword((value) => !value)}
              >
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </IconButton>
            </span>
          </Field>
          <p className="auth-hint" id="reset-password-hint">At least 8 characters.</p>
          {error ? <p className="auth-message is-error" role="alert">{error}</p> : null}
          <Button className="w-full" disabled={status === "saving"} type="submit" variant="primary">
            {status === "saving" ? "Saving…" : invited ? "Create account" : "Save new password"}
          </Button>
        </form>
      ) : null}
      {status === "invalid" && <Link className="account-action" href={signedIn ? "/settings" : "/login?reset=1"}>{signedIn ? "Account settings" : "Request a new link"}</Link>}
      {status === "done" || status === "invalid" ? (
        <p className="auth-switch auth-switch--standalone">
          <Link href="/login">Log in</Link>
        </p>
      ) : null}
    </section>
    </AuthCardMotion>
  );
}
