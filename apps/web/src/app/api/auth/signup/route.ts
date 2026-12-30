import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { APP_SESSION_COOKIE, sessionCookieOptions, signupLocalAccount } from "@/lib/auth/local";
import { signInRequestRefused } from "@/lib/auth/sign-in-origin";
import { AuthError, getAuthMode } from "@/lib/session";

export async function POST(request: Request) {
  try {
    if (getAuthMode() === "provider") {
      return NextResponse.json({ error: "Open your invitation to join tocblocs." }, { status: 403 });
    }
    if (signInRequestRefused(request)) return NextResponse.json({ error: "Sign-in unavailable." }, { status: 403 });
    const body = await request.json();
    const auth = await signupLocalAccount(body, request.headers.get("user-agent"));
    const response = NextResponse.json(auth, { status: 201 });
    response.cookies.set(APP_SESSION_COOKIE, auth.token, sessionCookieOptions());
    return response;
  } catch (error) {
    if (error instanceof ZodError) {
      return NextResponse.json({ error: "Enter a valid email and a password of at least 8 characters." }, { status: 400 });
    }
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Dayframe signup failed", error);
    return NextResponse.json(
      {
        error:
          "tocblocs account provisioning failed. Confirm the Supabase database schema is installed, then try logging in again."
      },
      { status: 500 }
    );
  }
}
