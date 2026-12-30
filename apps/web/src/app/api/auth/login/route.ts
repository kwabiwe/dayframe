import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { APP_SESSION_COOKIE, loginLocalAccount, sessionCookieOptions } from "@/lib/auth/local";
import { loginSupabaseAccount } from "@/lib/auth/supabase";
import { signInRequestRefused } from "@/lib/auth/sign-in-origin";
import { AuthError, getAuthMode } from "@/lib/session";

export async function POST(request: Request) {
  try {
    if (signInRequestRefused(request)) return NextResponse.json({ error: "Sign-in unavailable." }, { status: 403 });
    const body = await request.json();
    const auth =
      getAuthMode() === "provider"
        ? await loginSupabaseAccount(body, request.headers.get("user-agent"))
        : await loginLocalAccount(body, request.headers.get("user-agent"));
    const response = NextResponse.json(auth);
    response.cookies.set(APP_SESSION_COOKIE, auth.token, sessionCookieOptions());
    return response;
  } catch (error) {
    if (error instanceof ZodError) {
      return NextResponse.json({ error: "Enter a valid email and password." }, { status: 400 });
    }
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Dayframe login failed", error);
    return NextResponse.json(
      {
        error:
          "tocblocs account provisioning failed. Confirm the Supabase database schema is installed, then try logging in again."
      },
      { status: 500 }
    );
  }
}
