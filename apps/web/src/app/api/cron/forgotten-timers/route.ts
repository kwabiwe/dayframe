import { NextResponse } from "next/server";
import { sendDueForgottenTimerReminders } from "@/lib/forgotten-timer-devices";

export const dynamic = "force-dynamic";

async function dispatch(request: Request) {
  const authorization = request.headers.get("authorization");
  const secrets = [process.env.CRON_SECRET, process.env.DAYFRAME_FORGOTTEN_TIMER_CRON_SECRET];
  if (!secrets.some((secret) => secret && authorization === `Bearer ${secret}`)) {
    return new NextResponse(null, { status: 401 });
  }
  const entryId = new URL(request.url).searchParams.get("entryId");
  const staging = process.env.VERCEL_ENV === "preview" || process.env.NEXT_PUBLIC_DAYFRAME_DEPLOYMENT_ENV === "staging";
  if (staging && entryId === null) {
    return NextResponse.json({ error: "A test block ID is required in Staging." }, { status: 400 });
  }
  if (entryId !== null && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(entryId)) {
    return NextResponse.json({ error: "Invalid reminder block ID." }, { status: 400 });
  }
  try {
    const result = await sendDueForgottenTimerReminders(entryId);
    return NextResponse.json(result, {
      // Supabase Cron uses HEAD and only sees the status, so expose provider failures there.
      status: request.method === "HEAD" && result.failed > 0 ? 502 : 200,
      headers: { "Cache-Control": "private, no-store" }
    });
  } catch {
    return NextResponse.json({ error: "Reminder delivery failed." }, { status: 500 });
  }
}

export const GET = dispatch;

export async function HEAD(request: Request) {
  const result = await dispatch(request);
  return new NextResponse(null, { status: result.status, headers: { "Cache-Control": "private, no-store" } });
}
