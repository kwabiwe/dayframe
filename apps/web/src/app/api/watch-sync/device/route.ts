import { z } from "zod";
import { sessionDeviceResponse } from "@/lib/session-device-route";
import { normalizeViewerTimeZone } from "@/lib/viewer-time-zone";
import { registerWatchSyncDevice } from "@/lib/watch-sync-devices";

const Device = z.object({
  token: z.string().regex(/^[0-9a-f]{32,512}$/i).transform((token) => token.toLowerCase()),
  environment: z.enum(["development", "production"]),
  // Older builds send none: their pushes carry no total. An unknown zone is dropped, never refused.
  timeZone: z.string().max(64).optional().catch(undefined).transform((zone) => {
    const known = normalizeViewerTimeZone(zone);
    return known === "UTC" && zone !== "UTC" ? undefined : known;
  })
});

/** Registers the calling iPhone for silent timer pushes, which it relays to a paired Apple Watch. */
export function POST(request: Request) {
  return sessionDeviceResponse(request, Device, registerWatchSyncDevice);
}
