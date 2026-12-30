import { z } from "zod";
import { registerLiveActivityStartDevice } from "@/lib/live-activity-start-devices";
import { sessionDeviceResponse } from "@/lib/session-device-route";

const Device = z.object({
  token: z.string().regex(/^[0-9a-f]{32,512}$/i).transform((token) => token.toLowerCase()),
  environment: z.enum(["development", "production"])
});

/** Registers the calling iPhone's push-to-start token, so a block started on the web shows on it at once. */
export function POST(request: Request) {
  return sessionDeviceResponse(request, Device, registerLiveActivityStartDevice);
}
