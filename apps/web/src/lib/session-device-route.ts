import { NextResponse } from "next/server";
import type { z } from "zod";
import { authErrorResponse } from "@/lib/api-errors";
import { sessionTokenFromRequest } from "@/lib/auth/local";
import { resolveRequestSession } from "@/lib/ingest-auth";
import type { RequestSession } from "@/lib/session";

/** A signed-in iPhone registering a push token: at most 2 KB, 204 when saved, 401 when the session ended. */
export async function sessionDeviceResponse<T>(
  request: Request,
  schema: z.ZodType<T>,
  register: (session: RequestSession, sessionToken: string, device: T) => Promise<boolean>
) {
  try {
    const session = await resolveRequestSession(request, { requiredScopes: ["app:write"] });
    const token = sessionTokenFromRequest(request);
    if (!token) return new NextResponse(null, { status: 401 });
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
    const device = schema.safeParse(body);
    if (!device.success) return new NextResponse(null, { status: 400 });
    return new NextResponse(null, { status: await register(session, token, device.data) ? 204 : 401 });
  } catch (error) {
    return authErrorResponse(error) ?? new NextResponse(null, { status: 500 });
  }
}
