import { NextResponse } from "next/server";
import { z } from "zod";
import { authErrorResponse } from "@/lib/api-errors";
import { sessionTokenFromRequest } from "@/lib/auth/local";
import { resolveRequestSession } from "@/lib/ingest-auth";
import { registerWatchSyncDevice } from "@/lib/watch-sync-devices";

const Device = z.object({
  token: z.string().regex(/^[0-9a-f]{32,512}$/i).transform((token) => token.toLowerCase()),
  environment: z.enum(["development", "production"])
});

/** Registers the calling iPhone for silent timer pushes, which it relays to a paired Apple Watch. */
export async function POST(request: Request) {
  try {
    const session = await resolveRequestSession(request, { requiredScopes: ["app:write"] });
    const token = sessionTokenFromRequest(request);
    if (!token) return new NextResponse(null, { status: 401 });
    // Read at most 2 KB: a token and an environment are all this takes.
    const reader = request.body?.getReader();
    if (!reader) return new NextResponse(null, { status: 400 });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2048) {
        await reader.cancel();
        return new NextResponse(null, { status: 413 });
      }
      chunks.push(value);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return new NextResponse(null, { status: 400 });
    }
    const device = Device.safeParse(body);
    if (!device.success) return new NextResponse(null, { status: 400 });
    return new NextResponse(null, {
      status: await registerWatchSyncDevice(session, token, device.data) ? 204 : 401
    });
  } catch (error) {
    return authErrorResponse(error) ?? new NextResponse(null, { status: 500 });
  }
}
