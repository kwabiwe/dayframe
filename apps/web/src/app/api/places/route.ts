import { NextResponse } from "next/server";
import { ZodError, z } from "zod";
import { PlaceRoleSchema } from "@dayframe/shared";
import { authErrorResponse } from "@/lib/api-errors";
import { MissingRequiredColumnError } from "@/lib/db";
import {
  createPlace,
  createPlaceFromLearnedPlace,
  TimeEntryValidationError,
  deletePlace,
  PlaceDeleteBlockedError,
  PlaceDeleteBusyError,
  updatePlace
} from "@/lib/event-service";
import { resolveRequestSession } from "@/lib/ingest-auth";
import { PlaceRoleConflictError } from "@/lib/place-role-service";
import { getPlaces } from "@/lib/queries";

const placeFieldsSchema = z.object({
  name: z.string().trim().min(1, "Place name is required."),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  radiusMeters: z.number().int().min(25).max(2000).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  defaultCategoryId: z.string().uuid().nullable().optional(),
  defaultActivityDescription: z.string().trim().max(240).nullable().optional(),
  autoStart: z.boolean().optional(),
  loggingEnabled: z.boolean().optional(),
  // "Log automatically" (owner decision 14 Oct 2026); off whenever logging is off.
  autoLog: z.boolean().optional(),
  visitCaptureOptIn: z.boolean().optional()
});

const placeCreateSchema = placeFieldsSchema.extend({
  learnedPlaceId: z.string().uuid().optional(),
  // Adding a place straight into the Home or Work slot; the old holder can be renamed.
  role: PlaceRoleSchema.optional(),
  previousPlaceName: z.string().trim().min(1).max(120).nullable().optional(),
  // "Replace the old place" (PRD D19 A10): archive the old holder when it is within 300 m.
  archivePrevious: z.boolean().optional(),
  radiusMeters: z.number().int().min(25).max(2000).default(100),
  priority: z.number().int().min(0).max(100).default(5)
});

const placeUpdateSchema = placeFieldsSchema.partial().extend({
  id: z.string().uuid()
});

export async function GET(request: Request) {
  try {
    const session = await resolveRequestSession(request);
    return NextResponse.json({ places: await getPlaces(session) }, {
      headers: { "Cache-Control": "private, no-store" }
    });
  } catch (error) {
    const response = authErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

export async function POST(request: Request) {
  try {
    const session = await resolveRequestSession(request);
    const body = placeCreateSchema.parse(await request.json());
    const { learnedPlaceId, role, previousPlaceName, archivePrevious, ...placeInput } = body;
    const normalizedPlaceInput = normalizePlaceLoggingInput(placeInput);
    const newRole = role ? { role, previousPlaceName, archivePrevious } : undefined;
    const place = learnedPlaceId
      ? await createPlaceFromLearnedPlace(learnedPlaceId, normalizedPlaceInput, session, newRole)
      : await createPlace(normalizedPlaceInput, session, newRole);
    if (!place) return NextResponse.json({ error: "Learned place not found." }, { status: 404 });
    return NextResponse.json({ ok: true, place }, { status: 201 });
  } catch (error) {
    const response = authErrorResponse(error);
    if (response) return response;
    if (error instanceof ZodError) return NextResponse.json({ issues: error.issues }, { status: 400 });
    if (error instanceof TimeEntryValidationError) return NextResponse.json({ error: error.message }, { status: 422 });
    if (error instanceof PlaceRoleConflictError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    }
    if (error instanceof MissingRequiredColumnError) return NextResponse.json({ error: error.message }, { status: 500 });
    throw error;
  }
}

export async function PATCH(request: Request) {
  try {
    const session = await resolveRequestSession(request);
    const body = placeUpdateSchema.parse(await request.json());
    const normalizedBody = normalizePlaceLoggingInput(body);
    const place = await updatePlace(
      body.id,
      normalizedBody,
      session
    );
    if (!place) return NextResponse.json({ error: "Place not found." }, { status: 404 });
    return NextResponse.json({ ok: true, place });
  } catch (error) {
    const response = authErrorResponse(error);
    if (response) return response;
    if (error instanceof ZodError) return NextResponse.json({ issues: error.issues }, { status: 400 });
    if (error instanceof TimeEntryValidationError) return NextResponse.json({ error: error.message }, { status: 422 });
    throw error;
  }
}

function normalizePlaceLoggingInput<T extends {
  autoLog?: boolean;
  autoStart?: boolean;
  defaultActivityDescription?: string | null;
  defaultCategoryId?: string | null;
  loggingEnabled?: boolean;
}>(input: T) {
  return {
    ...input,
    // Turning logging off clears the defaults; otherwise only a default the client sent is touched,
    // so a partial PATCH (a name or a switch alone) never erases them (stability audit server-3).
    ...(input.loggingEnabled === false
      ? { defaultCategoryId: null, defaultActivityDescription: null }
      : {
          ...(input.defaultCategoryId === undefined ? {} : { defaultCategoryId: input.defaultCategoryId }),
          ...(input.defaultActivityDescription === undefined ? {} : { defaultActivityDescription: input.defaultActivityDescription })
        }),
    // Only when the client sent it (or turned logging off): an app build that predates the switch
    // sends no autoLog, and its saves must never turn a place's Log automatically off.
    ...(input.loggingEnabled === false ? { autoLog: false } : input.autoLog === undefined ? {} : { autoLog: input.autoLog }),
    autoStart: false
  };
}

export async function DELETE(request: Request) {
  try {
    const session = await resolveRequestSession(request);
    const id = new URL(request.url).searchParams.get("id");
    const parsedId = z.string().uuid().parse(id);
    const place = await deletePlace(parsedId, session);
    if (!place) return NextResponse.json({ error: "Place not found." }, { status: 404 });
    return NextResponse.json({ ok: true, id: place.id });
  } catch (error) {
    const response = authErrorResponse(error);
    if (response) return response;
    if (error instanceof ZodError) return NextResponse.json({ issues: error.issues }, { status: 400 });
    if (error instanceof PlaceDeleteBlockedError || error instanceof PlaceDeleteBusyError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    }
    throw error;
  }
}
