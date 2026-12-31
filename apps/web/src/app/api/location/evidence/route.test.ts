import { beforeEach, describe, expect, it, vi } from "vitest";

const session = {
  userId: "00000000-0000-4000-8000-000000000001",
  workspaceId: "00000000-0000-4000-8000-000000000010",
  authMode: "provider" as const,
  scopes: ["app:read", "app:write", "events:write"]
};

const reviewCountMock = vi.hoisted(() => vi.fn());
const mocks = vi.hoisted(() => ({
  resolveRequestSession: vi.fn(),
  ingestLocationEvidence: vi.fn(),
  query: vi.fn()
}));

vi.mock("@/lib/review-count", () => ({
  openReviewCountFor: reviewCountMock,
  withReviewCount: (body: object, reviewCount?: number) => reviewCount === undefined ? body : { ...body, reviewCount }
}));
vi.mock("@/lib/ingest-auth", () => ({ resolveRequestSession: mocks.resolveRequestSession }));
vi.mock("@/lib/sync-transaction", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/sync-transaction")>(),
  withSyncTransaction: async (_operation: string, work: (scope: unknown) => Promise<unknown>) =>
    work({ client: { query: mocks.query }, phase: vi.fn() })
}));
vi.mock("@/lib/db", () => ({
  pool: {},
  isLockNotAvailableError: (error: { code?: string }) => error?.code === "55P03",
  isStatementTimeoutError: (error: { code?: string }) => error?.code === "57014"
}));
vi.mock("@/lib/location/location-ingest-service", () => ({
  LOCATION_EVIDENCE_BODY_LIMIT_BYTES: 512 * 1024,
  LocationIngestError: class LocationIngestError extends Error {},
  ingestLocationEvidence: mocks.ingestLocationEvidence
}));

const { DELETE, POST } = await import("./route");

const deleteRequest = (owner: { userId: string; workspaceId: string } | null, headers?: HeadersInit) =>
  new Request("https://dayframe.test/api/location/evidence", {
    method: "DELETE", headers, ...(owner ? { body: JSON.stringify({ userId: owner.userId, workspaceId: owner.workspaceId }) } : {})
  });

describe("POST /api/location/evidence", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.resolveRequestSession.mockResolvedValue(session);
    mocks.ingestLocationEvidence.mockResolvedValue({
      ok: true,
      duplicateBatch: false,
      acknowledgedEvidenceIds: ["evidence-1"],
      segmentIds: [],
      warnings: []
    });
  });

  it("rejects an oversized request before parsing or authentication", async () => {
    const response = await POST(new Request("https://dayframe.test/api/location/evidence", {
      method: "POST",
      headers: { "content-length": String(512 * 1024 + 1) },
      body: "{}"
    }));

    expect(response.status).toBe(413);
    expect(mocks.resolveRequestSession).not.toHaveBeenCalled();
    expect(mocks.ingestLocationEvidence).not.toHaveBeenCalled();
  });

  it("cancels an oversized stream as soon as it crosses the byte limit", async () => {
    const chunks = [
      new Uint8Array(512 * 1024),
      new Uint8Array(1),
      new Uint8Array(1)
    ];
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    });
    const cancel = vi.fn();
    const init = {
      method: "POST",
      body: new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
      duplex: "half"
    };

    const response = await POST(new Request("https://dayframe.test/api/location/evidence", init));

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: "Location evidence batch is too large." });
    expect(pull).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.ingestLocationEvidence).not.toHaveBeenCalled();
  });

  it("returns 201 for a newly ingested private batch", async () => {
    const body = { clientBatchId: "batch-1", evidence: [{ clientEvidenceId: "evidence-1" }] };
    const response = await POST(new Request("https://dayframe.test/api/location/evidence", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }));

    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("vary")).toBe("Authorization, Cookie");
    expect(mocks.ingestLocationEvidence).toHaveBeenCalledWith(body, session, undefined, expect.objectContaining({ signal: expect.any(AbortSignal), deadlineAt: expect.any(Number) }));
  });

  it("keeps a multibyte character split across request chunks intact", async () => {
    const body = { clientBatchId: "café", evidence: [] };
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const split = bytes.indexOf(0xc3) + 1;
    const init = {
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, split));
          controller.enqueue(bytes.subarray(split));
          controller.close();
        }
      }),
      duplex: "half"
    };

    const response = await POST(new Request("https://dayframe.test/api/location/evidence", init));

    expect(response.status).toBe(201);
    expect(mocks.ingestLocationEvidence).toHaveBeenCalledWith(
      body, session, undefined, expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it("adds the open Review count for the phone's evening reminder", async () => {
    reviewCountMock.mockResolvedValueOnce(2);
    const response = await POST(new Request("https://dayframe.test/api/location/evidence", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientBatchId: "batch-1", evidence: [{ clientEvidenceId: "evidence-1" }] })
    }));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ ok: true, reviewCount: 2 });
    expect(reviewCountMock).toHaveBeenCalledWith(session, { cards: false });
  });

  it("returns a retryable busy response when owner processing is locked", async () => {
    mocks.ingestLocationEvidence.mockRejectedValueOnce({ code: "55P03" });
    const response = await POST(new Request("https://dayframe.test/api/location/evidence", {
      method: "POST",
      body: JSON.stringify({ clientBatchId: "batch-1", evidence: [{ clientEvidenceId: "evidence-1" }] })
    }));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ code: "location_processing_busy" });
  });

  it("correlates a private failure without trusting inbound IDs or database text", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    mocks.ingestLocationEvidence.mockImplementationOnce(async (_body, _session, _at, options) => {
      options.onLocationStage?.("bulk_evidence_write");
      throw { code: "55P03", syncPhase: "owner_lock", message: "private coordinates", detail: "private SQL" };
    });
    const response = await POST(new Request("https://dayframe.test/api/location/evidence", {
      method: "POST", body: "{}", headers: { "X-Dayframe-Request-Id": "private-client-value" }
    }));
    const body = await response.json();
    expect(response.headers.get("X-Dayframe-Request-Id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(body).toMatchObject({ code: "location_processing_busy", phase: "owner_lock", sqlState: "55P03" });
    expect(body.locationStage).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-client-value|private coordinates|private SQL/);
    log.mockRestore();
  });

  it("deletes only the authenticated owner's evidence with private response headers", async () => {
    const purgedAt = new Date("2026-12-30T12:00:00.123Z");
    mocks.query.mockResolvedValue({ rowCount: 3, rows: [{ purgedAt }] });
    const response = await DELETE(deleteRequest(session));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(mocks.query).toHaveBeenNthCalledWith(1,
      "select pg_advisory_xact_lock(hashtext($1), hashtext($2))",
      [session.workspaceId, session.userId]
    );
    expect(mocks.query).toHaveBeenNthCalledWith(2, expect.stringContaining("location_evidence_purges"), [session.workspaceId, session.userId]);
    expect(mocks.query).toHaveBeenNthCalledWith(3,
      expect.stringContaining("workspace_id = $1 and user_id = $2"),
      [session.workspaceId, session.userId]
    );
    expect(await response.json()).toEqual({ ok: true, deletedEvidenceCount: 3, historyMarker: purgedAt.toISOString() });
  });

  it("deletes nothing when the signed-in owner is not the one who confirmed", async () => {
    const other = "99999999-0000-4000-8000-000000000001";
    for (const request of [
      deleteRequest({ ...session, userId: other }), deleteRequest({ ...session, workspaceId: other }), deleteRequest(null)
    ]) expect((await DELETE(request)).status).toBe(409);
    expect(mocks.query).not.toHaveBeenCalled();
    // The iPhone's bearer token names its owner already.
    mocks.query.mockResolvedValue({ rows: [{ purgedAt: new Date() }], rowCount: 0 });
    expect((await DELETE(deleteRequest(null, { authorization: "Bearer synthetic" }))).status).toBe(200);
  });

  it("reports a busy purge without deleting evidence if the replay lock is held", async () => {
    mocks.query.mockRejectedValueOnce({ code: "55P03" });
    const response = await DELETE(deleteRequest(session));
    expect(response.status).toBe(503);
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });
});

describe("Location private early response correlation",()=>{
 it("adds private correlation headers to rejected authentication",async()=>{
  const {AuthError}=await import("@/lib/session");
  const log=vi.spyOn(console,"info").mockImplementation(()=>{});
  mocks.resolveRequestSession.mockRejectedValueOnce(new AuthError("Login required",401,"session_expired"));
  const response=await POST(new Request("https://dayframe.test/api/location/evidence",{method:"POST",body:"{}"}));
  expect(response.status).toBe(401);expect(response.headers.get("X-Dayframe-Request-Id")).toMatch(/^[0-9a-f-]{36}$/);
  expect(response.headers.get("Cache-Control")).toContain("private, no-store");
  expect(log).toHaveBeenCalledWith("location_sync",expect.any(String));
  expect(JSON.parse(log.mock.calls[0]![1] as string)).toMatchObject({outcome:"authentication_rejected"});log.mockRestore();
 });
});
