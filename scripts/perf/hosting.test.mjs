import { test } from "node:test";
import assert from "node:assert/strict";
import { budgets, evaluate, mobile } from "./hosting.mjs";
import { previewRevision, aggregate, audit, device } from "./hosting-cli.mjs";

const head = "a".repeat(40);
function sample(name, cpuMs = 600) {
  return {
    minutes: budgets[name][0],
    cpuMs,
    dbBytes: 50000,
    queries: 20,
    requests: 3,
    failures: 0,
    polls: 0,
    retries: 0,
    external: 0,
    loop: false,
    routes: { "/api/bootstrap": { cpuMs, requests: 3 } },
  };
}
function pair() {
  const candidate = {
    scope: "testflight",
    sha: head,
    backendSha: head,
    environment: "preview",
    deployment: "dpl_abc",
    checked: true,
    inventory: "clear",
    dataset: "fixture-v1",
    workload: "steps-v1",
    start: "2026-12-14T18:00:00Z",
    device: { build: 170, seconds: 324, cpu: 4, slope: 1, foreground: true, warmed: true },
    samples: Object.fromEntries(mobile.map((s) => [s, sample(s)])),
  };
  const baseline = {
    ...structuredClone(candidate),
    knownGood: true,
    sha: "b".repeat(40),
    start: "2026-12-10T18:00:00Z",
  };
  return { candidate, baseline, scope: "testflight", scenarios: mobile };
}
const check = (p) => evaluate(p, head, "clear").status;
test("boundary bands and independent confirmation, including a noisy repeat", () => {
  const p = pair();
  for (const [cpu, status] of [
    [659, "PASS"],
    [660, "INVESTIGATE"],
    [720, "INVESTIGATE"],
    [721, "INVESTIGATE"],
  ]) {
    p.candidate.samples.launch = sample("launch", cpu);
    assert.equal(check(p), status);
  }
  p.repeat = structuredClone(p.candidate);
  p.repeat.start = "2026-12-15T18:00:00Z";
  assert.equal(check(p), "BLOCK");
  p.repeat.samples.launch = sample("launch", 530);
  assert.equal(check(p), "PASS");
  p.candidate.samples.launch = sample("launch", 720);
  p.repeat.samples.launch = sample("launch", 720);
  assert.equal(check(p), "INVESTIGATE");
});
test("absolute caps, idle loops and repeated failures stop the first run", () => {
  for (const patch of [{ dbBytes: 250001 }, { loop: true }, { failures: 3 }, { retries: 1 }]) {
    const p = pair();
    Object.assign(p.candidate.samples.idle, patch);
    assert.equal(check(p), "BLOCK");
  }
  assert.equal(evaluate(pair(), head, "unexpected").status, "BLOCK");
});
test("missing, incomparable or stale evidence is unknown", () => {
  for (const change of [
    (p) => delete p.baseline.samples.watch,
    (p) => delete p.candidate.samples.location.retries,
    (p) => (p.candidate.samples.health.cpuMs = NaN),
    (p) => (p.baseline.dataset = "old"),
    (p) => (p.baseline.knownGood = false),
    (p) => (p.candidate.device.foreground = false),
    (p) => (p.candidate.sha = "c".repeat(40)),
    (p) => (p.candidate.environment = "production"),
    (p) => (p.scenarios = ["idle"]),
    (p) => (p.candidate.samples.timer.routes = {}),
  ]) {
    const p = pair();
    change(p);
    assert.equal(check(p), "UNKNOWN");
  }
});
test("route growth is visible even when overall CPU and bytes stay flat", () => {
  const p = pair();
  p.candidate.samples.launch.routes = {
    "/api/bootstrap": { cpuMs: 400, requests: 2 },
    "/api/events": { cpuMs: 200, requests: 1 },
  };
  assert.equal(check(p), "INVESTIGATE");
});
test("job-only check requires an exercised idle probe and no dispatch", () => {
  const p = pair();
  p.scope = "job";
  p.scenarios = ["jobIdle", "jobDue"];
  for (const r of [p.baseline, p.candidate]) {
    r.scope = "job";
    r.backendSha = r.sha;
    delete r.device;
    r.samples = {
      jobIdle: { ...sample("jobIdle", 0), exercised: true, routes: {}, requests: 0, queries: 5, dbBytes: 100 },
      jobDue: { ...sample("jobDue"), exercised: true, external: 1 },
    };
  }
  assert.equal(check(p), "PASS");
  p.candidate.samples.jobIdle.external = 1;
  assert.equal(check(p), "BLOCK");
});
test("bounded Preview capture counts frames and polls, discards payloads and rejects incomplete logs", () => {
  const { candidate: r } = pair();
  r.windows = { launch: { external: 0, retries: 0, loop: false } };
  const query = { startTime: r.start, endTime: "2026-12-14T18:01:00Z", granularity: { minutes: 1 } };
  const row = { timestamp: r.start, route: "/api/timer-state", httpStatus: "200" };
  const requests = {
    query,
    summary: [{ ...row, vercel_function_invocation_count_count: 1 }],
    data: [{ ...row, vercel_function_invocation_count_count: 1 }],
  };
  const cpu = {
    query,
    summary: [{ ...row, vercel_function_invocation_function_cpu_time_ms_sum: 21 }],
    data: [{ ...row, vercel_function_invocation_function_cpu_time_ms_sum: 21 }],
  };
  const logs = ["private", "df-pg-v1 15", "df-pg-v1 20"].map((message) => ({
    data: { message, environment: "preview", timestamp: r.start, deploymentId: r.deployment },
  }));
  logs.push({
    type: "summary",
    timeRange: { start: r.start, end: query.endTime },
    pagination: { hasMore: false },
    recordsReturned: 3,
    excludedIntervals: [],
  });
  const { launch } = aggregate(r, requests, cpu, logs);
  assert.deepEqual([launch.polls, launch.dbBytes, launch.queries, launch.cpuMs], [1, 35, 2, 21]);
  assert.ok(!JSON.stringify(launch).includes("private"));
  logs.at(-1).pagination.hasMore = true;
  assert.throws(() => aggregate(r, requests, cpu, logs));
});
test("scheduler audit catches Staging calls and failed integrations", () => {
  const item = {
    route: "/api/cron/forgotten-timers",
    environment: "production",
    httpStatus: "200",
    vercel_function_invocation_count_count: 5,
  };
  assert.equal(
    audit([
      item,
      { ...item, environment: "preview" },
      { ...item, route: "/api/integrations/v1/time/current", httpStatus: 401 },
    ]).length,
    2,
  );
});
test("parse the existing warmed gate and reject suspended readings", () => {
  const log =
    "com.layereight.dayframe.staging build 170, pid 123\nstart: pid=123 cpu-percent=1\nend: pid=123 cpu-percent=2\nwindow 301 s: CPU 4.2 % of a core, footprint +2.1 MiB (+0.42 MiB a minute)\n";
  assert.equal(device(log + log, true).cpu, 4.2);
  assert.throws(() => device(log + log.replace("percent=2", "percent=None"), true));
  assert.throws(() => device(log, true));
});

test("only matching successful Preview scheduler probes are accounted for", () => {
  const route = "/api/cron/forgotten-timers";
  const probe = {
    route,
    environment: "preview",
    deploymentId: "dpl_test",
    httpStatus: "200",
    vercel_function_invocation_count_count: 1,
  };
  const runs = [
    {
      deployment: "dpl_test",
      start: "2026-12-15T18:00:00Z",
      samples: { jobDue: { routes: { [route]: { requests: 1 } } } },
    },
  ];
  assert.deepEqual(audit([probe], runs), []);
  assert.equal(audit([{ ...probe, httpStatus: "401" }], runs).length, 1);
  assert.equal(audit([{ ...probe, vercel_function_invocation_count_count: 2 }], runs).length, 1);
});
test("backend and integration runs require relevant work without a phone", () => {
  for (const scope of ["backend", "integration"]) {
    const p = pair();
    p.scope = scope;
    p.scenarios = scope === "backend" ? ["idle", "calendar"] : ["jobIdle", "integration"];
    for (const r of [p.baseline, p.candidate]) {
      r.scope = scope;
      r.backendSha = r.sha;
      delete r.device;
      r.samples = {
        ...r.samples,
        integration: { ...sample("integration"), exercised: true },
        jobIdle: { ...sample("jobIdle", 0), exercised: true, routes: {}, requests: 0, queries: 0, dbBytes: 0 },
      };
    }
    assert.equal(check(p), "PASS");
    p.scenarios.pop();
    assert.equal(check(p), "UNKNOWN");
  }
});

test("verify Preview source, readiness and environment before collecting", () => {
  const run = pair().candidate;
  const info = {
    name: "dayframe-web",
    id: run.deployment,
    readyState: "READY",
    target: null,
    ready: 123,
    gitSource: { sha: head },
  };
  assert.equal(previewRevision(info, run), head);
  assert.throws(() => previewRevision({ ...info, target: "production" }, run));
  assert.throws(() => previewRevision({ ...info, ready: Date.parse(run.start) + 1 }, run));
  assert.throws(() => previewRevision(info, { ...run, scope: "backend", sha: "c".repeat(40) }));
});

test("scheduler audit checks groups beyond 100 and rejects a saturated result", () => {
  const normal = { route: "/api/bootstrap" };
  const unexpected = {
    route: "/api/cron/unexpected",
    environment: "preview",
    httpStatus: "200",
    vercel_function_invocation_count_count: 1,
  };
  assert.equal(audit([...Array(102).fill(normal), unexpected]).length, 1);
  assert.throws(() => audit(Array(500).fill(normal)), /scheduler coverage/);
});
