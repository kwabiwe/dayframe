"use client";
import { useEffect, useState } from "react";
const marks = {
  apple: (
    <svg width="20" height="21" viewBox="0 0 24 24" fill="currentColor">
      <path d="M17.5 12.8c0-2 1.1-3.7 2.8-4.7-1-1.4-2.6-2.3-4.4-2.3-1.8-.2-3.5 1-4.4 1-.9 0-2.2-1-3.8-.9C4.3 6 2.2 9.2 2.4 13c.2 3.7 3.6 10 6.1 9.9 1.4-.1 1.8-.9 3.8-.9s2.3.9 3.9.8c2-.1 4.1-3.5 4.9-6-2-.8-3.6-2-3.6-4zM16.4.5c-2.7.3-5.1 2.7-4.8 5.3 2.6.1 4.9-2.5 4.8-5.3z" />
    </svg>
  ),
  google: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" strokeWidth="4.2">
      <path stroke="#4285f4" d="M12 12h9a9 9 0 0 1-3.3 7.2" />
      <path stroke="#34a853" d="M18 19a9 9 0 0 1-14-3" />
      <path stroke="#fbbc05" d="M4 16a9 9 0 0 1 0-8" />
      <path stroke="#ea4335" d="M4 8a9 9 0 0 1 14-3" />
    </svg>
  ),
};
type Provider = keyof typeof marks;
const storageKey = "tocblocs.oauth";
async function request(provider: Provider, exchange?: { code: string; verifier: string }) {
  const response = await fetch("/api/auth/social", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, mobile: false, exchange }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

export function SocialLogin({ next, disabled }: { next: string | null; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function failed(e: unknown) {
    setBusy(false);
    setError(e instanceof Error ? e.message : "Try signing in with email.");
  }
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const code = params.get("code");
    if (!code && !params.has("error") && !location.hash.startsWith("#error=")) return;
    history.replaceState(null, "", "/login");
    const pending = sessionStorage.getItem(storageKey);
    sessionStorage.removeItem(storageKey);
    if (!pending || !code) {
      queueMicrotask(() => failed(new Error("Sign-in wasn’t completed. Use the email you joined with.")));
      return;
    }
    const { provider, verifier, destination } = JSON.parse(pending);
    queueMicrotask(() => setBusy(true));
    void request(provider, { code, verifier })
      .then(() => {
        location.replace(new URL(destination, location.origin).origin === location.origin ? destination : "/");
      })
      .catch(failed);
  }, []);
  async function start(provider: Provider) {
    queueMicrotask(() => setBusy(true));
    setError("");
    try {
      const { url, verifier } = await request(provider);
      sessionStorage.setItem(storageKey, JSON.stringify({ provider, verifier, destination: next || "/" }));
      location.assign(url);
    } catch (e) {
      failed(e);
    }
  }
  return (
    <>
      <div className="account-divider">or continue with</div>
      <div className="account-social">
        {(["apple", "google"] as const).map((provider) => (
          <button type="button" key={provider} disabled={disabled || busy} onClick={() => start(provider)}>
            {marks[provider]} {provider === "apple" ? "Apple" : "Google"}
          </button>
        ))}
      </div>
      {error && (
        <p className="auth-message is-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
