import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { APP_SESSION_COOKIE, sessionCookieOptions } from "@/lib/auth/local";
import { loginSocialAccount, socialProvider } from "@/lib/auth/supabase";
import { AuthError, getAuthMode } from "@/lib/session";

const input = z.object({
  provider: z.enum(["apple", "google"]),
  mobile: z.boolean(),
  exchange: z
    .object({
      code: z.string().min(1).max(1024),
      verifier: z.string().regex(/^[A-Za-z0-9_-]{64}$/),
    })
    .optional(),
});

export async function POST(request: Request) {
  const origin = new URL(request.url).origin;
  const fail = (error: string, status: number) => NextResponse.json({ error }, { status });
  if (
    getAuthMode() !== "provider" ||
    request.headers.get("content-type")?.split(";")[0] !== "application/json" ||
    (request.headers.has("origin") && request.headers.get("origin") !== origin)
  ) {
    return fail("Sign-in unavailable.", 403);
  }
  const parsed = input.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail("Start sign-in again.", 400);
  const { provider, mobile, exchange } = parsed.data;
  try {
    const base = await socialProvider(provider);
    if (!exchange) {
      const verifier = randomBytes(48).toString("base64url");
      const scheme = process.env.VERCEL_ENV === "production" ? "dayframe" : "dayframe-staging";
      const url = new URL("/auth/v1/authorize", base);
      url.search = new URLSearchParams({
        provider,
        redirect_to: mobile ? scheme + "://auth/callback" : origin + "/login",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "s256",
      }).toString();
      return NextResponse.json({ url: url.href, verifier }, { headers: { "Cache-Control": "no-store" } });
    }
    const auth = await loginSocialAccount(base, provider, exchange, request.headers.get("user-agent"));
    const response = NextResponse.json(mobile ? auth : { ok: true }, { headers: { "Cache-Control": "no-store" } });
    if (!mobile) response.cookies.set(APP_SESSION_COOKIE, auth.token, sessionCookieOptions());
    return response;
  } catch (error) {
    return error instanceof AuthError
      ? fail(error.message, error.status)
      : fail("Couldn’t sign in. Try email instead.", 502);
  }
}
