import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { budgets, evaluate, mobile } from "./hosting.mjs";

const read = (path) => readFileSync(path, "utf8");
const json = (path) => JSON.parse(read(path));
const minute = 60000;
const scopes = {
  testflight: mobile,
  backend: ["idle", "launch"],
  job: ["jobIdle", "jobDue"],
  integration: ["jobIdle", "integration"],
};
function template(scope, start) {
  requireData(Object.hasOwn(scopes, scope), "scope");
  const windows = Object.fromEntries(
    scopes[scope].map((name) => [
      name,
      {
        retries: null,
        external: null,
        loop: null,
        ...(["jobIdle", "jobDue", "integration"].includes(name)
          ? { exercised: null, localBytes: null, localQueries: null }
          : {}),
      },
    ]),
  );
  return {
    scope,
    start,
    sha: git("rev-parse", "HEAD"),
    deployment: "",
    dataset: "",
    workload: "",
    checked: null,
    inventory: null,
    ...(scope === "testflight" ? { foreground: null } : {}),
    windows,
  };
}
const options = {
  encoding: "utf8",
  maxBuffer: 32 * 1024 * 1024,
  stdio: ["ignore", "pipe", "pipe"],
  timeout: 45000,
};
const git = (...args) => execFileSync("git", args, options).trim();
function requireData(ok, message) {
  if (!ok) throw new Error(message);
}

export function macInventory() {
  if (process.platform !== "darwin") return "unknown";
  // Installed but unloaded plists are not active jobs. Never print commands or credentials.
  const cron = spawnSync("crontab", ["-l"], options);
  if (cron.status !== 0 && !/no crontab/i.test(cron.stderr)) return "unknown";
  const jobs = execFileSync("launchctl", ["list"], options);
  const lines = cron.stdout.split("\n").filter((l) => !/^\s*#/.test(l));
  return /dayframe/i.test([jobs, ...lines].join("\n")) ? "unexpected" : "clear";
}

function vercel(...args) {
  const bin = process.env.DAYFRAME_VERCEL_CLI || "vercel";
  return execFileSync(bin, [...args, "--scope", "dayframeworkshop", "--json"], options);
}

export function device(log, foreground) {
  const samples = [
    ...log.matchAll(
      /com\.layereight\.dayframe\.staging build (\d+), pid (\d+)[^]*?window (\d+) s: CPU ([\d.]+) % of a core, footprint .*?\(([+-]?[\d.]+) MiB a minute\)/g,
    ),
  ];
  const [a, b] = samples;
  requireData(
    log.split("com.layereight.dayframe.staging build ").length === 3,
    "need exactly two complete readings",
  );
  requireData(
    samples.length === 2 &&
      a[1] === b[1] &&
      a[2] === b[2] &&
      +a[3] >= 300 &&
      samples.every(([s, , pid]) => !s.includes("cpu-percent=None") && s.split("pid=" + pid + " ").length === 3),
    "device samples",
  );
  return { build: +b[1], seconds: +b[3], cpu: +b[4], slope: +b[5], warmed: true, foreground };
}

export function ranges(run) {
  let at = Date.parse(run.start);
  requireData(
    at % minute === 0 && run.start.endsWith("Z") && Object.keys(run.windows).length,
    "UTC minute windows",
  );
  return Object.entries(run.windows).map(([name, observations]) => {
    requireData(Object.hasOwn(budgets, name), "scenario");
    const start = at;
    const minutes = budgets[name][0];
    at += minutes * minute;
    return { name, start, end: at, minutes, observations };
  });
}

export function aggregate(run, requests, cpu, logs) {
  const windows = ranges(run);
  const summary = logs.at(-1);
  requireData(
    summary?.type === "summary" &&
      summary.pagination?.hasMore === false &&
      summary.excludedIntervals?.length === 0 &&
      summary.recordsReturned === logs.length - 1,
    "incomplete logs",
  );
  requireData(
    Date.parse(summary.timeRange?.start) === windows[0].start &&
      Date.parse(summary.timeRange?.end) === windows.at(-1).end,
    "log window",
  );
  const pg = [];
  for (const { data } of logs.slice(0, -1)) {
    requireData(
      data?.deploymentId === run.deployment && data.environment === "preview" && !data.truncated,
      "log scope",
    );
    const match = /^df-pg-v1 (\d+)$/.exec(data.message?.trim());
    if (match) pg.push({ timestamp: data.timestamp, bytes: Number(match[1]) });
  }
  requireData(pg.length > 0 && pg.every((x) => x.bytes >= 6), "no PG measurement control");
  for (const [report, field] of [
    [requests, "vercel_function_invocation_count_count"],
    [cpu, "vercel_function_invocation_function_cpu_time_ms_sum"],
  ]) {
    const totals = (rows) => rows.reduce((n, row) => n + row[field], 0);
    requireData(Math.abs(totals(report.summary) - totals(report.data)) < 0.01, "partial metric buckets");
    requireData(
      report.query.granularity.minutes === 1 &&
        Date.parse(report.query.startTime) === windows[0].start &&
        Date.parse(report.query.endTime) === windows.at(-1).end &&
        report.summary.length < 100,
      "metric coverage",
    );
  }
  const samples = {};
  for (const { start, end, name, observations, minutes } of windows) {
    const during = (x) => Date.parse(x.timestamp) >= start && Date.parse(x.timestamp) < end;
    const routes = Object.create(null);
    const db = pg.filter(during);
    const row = (samples[name] = {
      minutes,
      routes,
      queries: db.length,
      dbBytes: db.reduce((a, x) => a + x.bytes, 0),
      requests: 0,
      cpuMs: 0,
      failures: 0,
      polls: 0,
      external: observations.external,
      retries: observations.retries,
      loop: observations.loop,
    });
    for (const [report, key, field] of [
      [requests, "requests", "vercel_function_invocation_count_count"],
      [cpu, "cpuMs", "vercel_function_invocation_function_cpu_time_ms_sum"],
    ]) {
      for (const item of report.data.filter(during)) {
        const n = item[field];
        requireData(Number.isFinite(n) && n >= 0, "invalid metric");
        if (!n) continue;
        const route = item.route;
        requireData(typeof route === "string" && !/[?#]/.test(route), "route");
        const value = (routes[route] ??= { cpuMs: 0, requests: 0 });
        value[key] += n;
        row[key] += n;
        if (key === "requests") {
          requireData(/^[1-5]\d\d$/.test(item.httpStatus), "unknown request outcome");
          if (+item.httpStatus >= 400) row.failures += n;
          if (["/api/timer-state", "/api/integrations/v1/time/current"].includes(route)) row.polls += n;
          if (route.startsWith("/api/cron/") && name !== "jobDue") row.loop = true;
          if (n > 30) row.loop = true;
        }
      }
    }
    requireData(
      Object.values(routes).every((v) => v.requests > 0 && v.cpuMs > 0),
      "unmatched route metrics",
    );
    requireData(!row.requests || row.queries > 0 || observations.noDatabase === true, "missing query evidence");
    if (name === "jobIdle" || name === "jobDue" || name === "integration") {
      // Include the local job/SQL probe, which cannot appear in Vercel PG logs.
      requireData(
        [observations.localQueries, observations.localBytes].every((n) => Number.isSafeInteger(n) && n >= 0),
        "missing local counters",
      );
      row.exercised = observations.exercised;
      row.queries += observations.localQueries;
      row.dbBytes += observations.localBytes;
    }
  }
  return samples;
}

export function previewRevision(info, run) {
  const sha = info.gitSource?.sha ?? info.meta?.githubCommitSha ?? info.meta?.gitCommitSha;
  requireData(
    info.id === run.deployment &&
      info.name === "dayframe-web" &&
      info.readyState === "READY" &&
      (info.target === null || info.target === "preview") &&
      Number.isFinite(info.ready) &&
      info.ready <= Date.parse(run.start) &&
      /^[a-f0-9]{40}$/.test(sha),
    "unverified Staging Preview",
  );
  // A mobile-only release can reuse a pinned, unchanged measurement backend.
  requireData(run.scope === "testflight" || sha === run.sha, "wrong backend revision");
  return sha;
}

function collect(path, log) {
  const { start, windows, scope, dataset, workload, deployment, checked, inventory, foreground, sha } = json(path);
  requireData(sha === git("rev-parse", "HEAD"), "candidate moved");
  const run = {
    start,
    windows,
    scope,
    dataset,
    workload,
    deployment,
    checked,
    inventory,
    environment: "preview",
    sha,
  };
  requireData(/^dpl_\w+$/.test(deployment) && !git("status", "--porcelain"), "dirty source or missing deployment");
  const info = JSON.parse(
    execFileSync(
      process.env.DAYFRAME_VERCEL_CLI || "vercel",
      ["api", "/v13/deployments/" + deployment, "--scope", "dayframeworkshop"],
      options,
    ),
  );
  run.backendSha = previewRevision(info, run);
  if (scope === "testflight") {
    if (run.backendSha !== sha) {
      requireData(
        !git(
          "diff",
          "--name-only",
          run.backendSha,
          sha,
          "--",
          "apps/web",
          "packages",
          "supabase",
          "package.json",
          "package-lock.json",
          "vercel.json",
        ),
        "Preview does not match backend inputs",
      );
    }
    run.device = device(read(log), foreground);
  }
  const until = ranges(run).at(-1).end;
  requireData(until <= Date.now(), "unfinished window");
  const args = [
    "--project",
    "dayframe-web",
    "--environment",
    "preview",
    "--since",
    start,
    "--until",
    new Date(until).toISOString(),
  ];
  const metrics = (name, ...extra) =>
    JSON.parse(
      vercel(
        "metrics",
        "vercel.function_invocation." + name,
        ...args,
        "--query",
        "deploymentId:" + deployment,
        "--granularity",
        "1m",
        "--group-by",
        "route",
        "--limit",
        "100",
        ...extra,
      ),
    );
  const logs = vercel("logs", ...args, "--deployment", deployment, "--limit", "10000")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  run.samples = aggregate(
    run,
    metrics("count", "--group-by", "httpStatus"),
    metrics("function_cpu_time_ms", "--aggregation", "sum"),
    logs,
  );
  delete run.windows;
  return run;
}

const schedulerGroupLimit = 500;

// A single on-demand audit, never a second scheduled monitor.
export function audit(summary, runs = [], since = 0) {
  requireData(Array.isArray(summary) && summary.length > 0 && summary.length < schedulerGroupLimit, "scheduler coverage");
  const suspicious = [];
  for (const {
    route,
    environment,
    httpStatus,
    deploymentId,
    vercel_function_invocation_count_count: n,
  } of summary) {
    if (!route?.startsWith("/api/cron/") && !route?.startsWith("/api/integrations/")) continue;
    requireData(Number.isInteger(n) && n > 0 && Number.isInteger(+httpStatus), "scheduler dimensions");
    // Only discount successful, measured jobDue invocations on this same deployment.
    if (environment === "preview" && route.startsWith("/api/cron/") && +httpStatus === 200) {
      const expected = runs
        .filter((r) => r.deployment === deploymentId && Date.parse(r.start) >= since)
        .reduce((total, r) => total + (r.samples.jobDue?.routes[route]?.requests ?? 0), 0);
      if (expected === n) continue;
    }
    if (
      (n >= 3 && +httpStatus >= 400) ||
      (route.startsWith("/api/cron/") &&
        (environment !== "production" || route !== "/api/cron/forgotten-timers" || n >= 60))
    ) {
      suspicious.push([environment, route, httpStatus, n].join(" "));
    }
  }
  return suspicious;
}

function recentJobs(runs = []) {
  const report = JSON.parse(
    vercel(
      "metrics",
      "vercel.function_invocation.count",
      "--project",
      "dayframe-web",
      "--since",
      "24h",
      "--group-by",
      "route",
      "--group-by",
      "environment",
      "--group-by",
      "httpStatus",
      "--group-by",
      "deploymentId",
      "--limit",
      String(schedulerGroupLimit),
    ),
  );
  return audit(report.summary, runs, Date.parse(report.query.startTime));
}

function actual(start, end) {
  const since = Date.parse(start),
    until = Date.parse(end);
  requireData(
    until <= Date.now() && until - since === 86400000 && since % 86400000 === 0,
    "complete UTC day required",
  );
  const data = JSON.parse(vercel("usage", "--since", start, "--until", end, "--group-by", "project"));
  const hours = data.groupBy.data
    .find((p) => p.name === "dayframe-web")
    ?.services.find((x) => x.product === "fluidCpuDuration")?.quantity;
  requireData(
    Number.isFinite(hours) && Date.parse(data.period.from) === since && Date.parse(data.period.to) === until,
    "billing window",
  );
  return (
    "Metered Vercel Active CPU " +
    (hours * 60).toFixed(3) +
    " min (all environments, billing may lag). Check the existing alert and production uncached egress for the same day."
  );
}

export function gate(scope, path) {
  const { baseline, candidate, repeat } = json(path);
  const head = git("rev-parse", "HEAD");
  requireData(!git("status", "--porcelain"), "dirty source");
  const scenarios = Object.keys(candidate.samples);
  requireData(
    /^[a-f0-9]{40}$/.test(baseline.sha) &&
      git("rev-parse", "--verify", baseline.sha + "^{commit}") === baseline.sha,
    "baseline commit",
  );
  const duration = scenarios.reduce((n, k) => n + (budgets[k]?.[0] ?? 0) * minute, 0);
  const starts = [baseline, candidate, ...(repeat ? [repeat] : [])]
    .map((r) => Date.parse(r.start))
    .sort((a, b) => a - b);
  requireData(
    starts.every((at, i) => at + duration <= Date.now() && (!i || at - starts[i - 1] >= duration)),
    "overlapping or future samples",
  );
  for (const run of [baseline, candidate, ...(repeat ? [repeat] : [])]) {
    requireData(JSON.stringify(Object.keys(run.samples)) === JSON.stringify(scenarios), "workload order");
  }
  const result = evaluate({ scope, baseline, candidate, repeat, scenarios }, head, macInventory());
  const sum = (k) => Math.round(Object.values(candidate.samples).reduce((n, r) => n + r[k], 0));
  const line =
    `Hosting ${result.status} ${scope} ${head.slice(0, 9)} vs ${baseline.sha.slice(0, 9)}` +
    ` | observed ${sum("cpuMs")} ms CPU, ~${sum("dbBytes")} DB bytes, ${sum("queries")} queries,` +
    ` ${sum("requests")} requests, ${sum("polls")} polls, ${sum("retries")} retries`;
  if (result.status !== "PASS") throw new Error(line + " | " + result.reasons.slice(0, 6).join(", "));
  const suspicious = recentJobs([baseline, candidate, ...(repeat ? [repeat] : [])]);
  if (suspicious.length)
    throw new Error("INVESTIGATE recent scheduler/integration traffic: " + suspicious.join(", "));
  return line;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [action, path, extra] = process.argv.slice(2);
    if (action === "template") console.log(JSON.stringify(template(path, extra), null, 2));
    else if (action === "pair") {
      const baseline = json(path),
        candidate = json(extra);
      console.log(
        JSON.stringify(
          { baseline, candidate, ...(process.argv[5] ? { repeat: json(process.argv[5]) } : {}) },
          null,
          2,
        ),
      );
    } else if (action === "collect") console.log(JSON.stringify(collect(path, extra), null, 2));
    else if (action === "inventory") {
      const mac = macInventory(),
        flags = recentJobs();
      console.log({ mac, flags });
      if (mac !== "clear" || flags.length) process.exitCode = 1;
    } else if (action === "actual") console.log(actual(path, extra));
    else if (action === "plan")
      console.table(
        ranges(json(path)).map(({ name, start, end }) => ({
          name,
          start: new Date(start).toISOString(),
          end: new Date(end).toISOString(),
        })),
      );
    else console.log(gate(action, path));
  } catch (e) {
    console.error(
      e.code || e.status !== undefined || e instanceof SyntaxError || e instanceof TypeError
        ? "Hosting UNKNOWN: missing/invalid evidence or unavailable provider"
        : e.message,
    );
    process.exitCode = 1;
  }
}
