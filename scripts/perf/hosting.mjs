// Columns: window minutes, function CPU ms, PG response bytes, query cycles,
// function requests, polls, retries, outbound calls. Initial limits, not measurements.
export const budgets = {
  launch: [1, 2000, 1500000, 120, 25, 4, 1, 4],
  idle: [5, 750, 250000, 40, 15, 12, 0, 0],
  timer: [2, 2500, 1200000, 160, 32, 6, 1, 6],
  calendar: [1, 1600, 1500000, 100, 18, 3, 1, 2],
  reports: [1, 1600, 1500000, 100, 18, 3, 1, 2],
  background: [2, 1200, 750000, 70, 14, 4, 1, 2],
  reconnect: [2, 2000, 1000000, 130, 24, 5, 3, 4],
  health: [2, 2000, 1000000, 120, 20, 4, 2, 4],
  location: [2, 1500, 750000, 90, 16, 4, 2, 4],
  watch: [2, 1500, 750000, 90, 16, 4, 2, 4],
  jobIdle: [5, 0, 5000, 5, 0, 0, 0, 0],
  jobDue: [1, 1000, 250000, 40, 4, 1, 1, 1],
  integration: [2, 1000, 250000, 40, 8, 4, 1, 2],
};
export const mobile = Object.keys(budgets).slice(0, 10);
const keys = ["cpuMs", "dbBytes", "queries", "requests", "polls", "retries", "external"];
const noise = [50, 8192, 2, 1, 1, 0, 0];
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const valid = (k, n) => (k === "cpuMs" ? Number.isFinite(n) && n >= 0 : count(n));
const sha = (s) => /^[a-f0-9]{40}$/.test(s);
const id = (s) => typeof s === "string" && s.trim().length > 0;
const close = (a, b) => Math.abs(a - b) < 0.01;

export function evaluate({ baseline, candidate, repeat, scope, scenarios }, head, mac) {
  const issues = { BLOCK: [], UNKNOWN: [], INVESTIGATE: [] };
  const { BLOCK, UNKNOWN, INVESTIGATE } = issues;
  const required = {
    testflight: mobile,
    backend: ["idle"],
    job: ["jobIdle", "jobDue"],
    integration: ["jobIdle", "integration"],
  }[scope];
  if (
    !Array.isArray(required) ||
    !Array.isArray(scenarios) ||
    !required.every((s) => scenarios.includes(s)) ||
    (scope === "backend" && !scenarios.some((s) => s !== "idle"))
  )
    UNKNOWN.push("scope");
  if (mac === "unexpected") BLOCK.push("unapproved Mac scheduler");
  else if (mac !== "clear") UNKNOWN.push("Mac inventory");
  if (!sha(head) || candidate?.sha !== head || !sha(baseline?.sha) || baseline?.knownGood !== true)
    UNKNOWN.push("revision/baseline");
  if (baseline?.start === candidate?.start || (repeat && repeat.start === baseline?.start))
    UNKNOWN.push("reused run");
  const runs = [baseline, candidate, ...(repeat ? [repeat] : [])];
  if (
    repeat &&
    (repeat.sha !== head || repeat.deployment !== candidate?.deployment || repeat.start === candidate?.start)
  )
    UNKNOWN.push("repeat");
  for (const r of runs) {
    if (
      r?.environment !== "preview" ||
      !/^dpl_\w+$/.test(r?.deployment) ||
      !Number.isFinite(Date.parse(r?.start)) ||
      !["dataset", "workload", "scope"].every((k) => id(r?.[k]) && r[k] === candidate?.[k]) ||
      r.scope !== scope ||
      r.checked !== true ||
      r.inventory !== "clear"
    )
      UNKNOWN.push("unmatched Staging run or incomplete checks");
    if (!sha(r?.backendSha) || (scope !== "testflight" && r.backendSha !== r.sha))
      UNKNOWN.push("backend revision");
    if (r?.inventory === "unexpected") BLOCK.push("unexpected job");
    if (
      scope === "testflight" &&
      (r?.device?.foreground !== true ||
        !count(r.device.build) ||
        !(r.device.build > 0) ||
        !valid("cpuMs", r.device.cpu) ||
        !Number.isFinite(r.device.slope) ||
        !(r.device.seconds >= 300) ||
        r.device.warmed !== true)
    )
      UNKNOWN.push("warmed iPhone");
    else if (scope === "testflight" && (r.device.cpu > 10 || r.device.slope > 2)) BLOCK.push("device budget");
  }
  const regressions = new Set();
  function compare(label, before, now, again, floor) {
    const noisy = (n) => n - before <= floor || n < before * 1.1 - 1e-7;
    if (noisy(now) || (again !== undefined && noisy(again))) return;
    const large = (n) => n - before > floor && n > before * 1.2 + 1e-7;
    if (large(now) && large(again)) BLOCK.push(label);
    else regressions.add(label);
  }
  for (const s of Array.isArray(scenarios) ? new Set(scenarios) : []) {
    if (!Object.hasOwn(budgets, s)) {
      UNKNOWN.push("scenario");
      continue;
    }
    const [minutes, ...limits] = budgets[s];
    const rows = runs.map((r) => r?.samples?.[s]);
    for (const row of rows) {
      if (
        row?.loop === true ||
        row?.failures >= 3 ||
        row?.retries >= 5 ||
        (s === "jobIdle" && (row?.external > 0 || row?.requests > 0))
      )
        BLOCK.push(s + " loop/failure/idle work");
      if ((s === "jobIdle" || s === "jobDue" || s === "integration") && row?.exercised !== true)
        UNKNOWN.push(s + " trigger");
      if (
        !row ||
        row.minutes !== minutes ||
        row.loop !== false ||
        !count(row.failures) ||
        !keys.every((k) => valid(k, row[k])) ||
        !row.routes ||
        Array.isArray(row.routes) ||
        !Object.values(row.routes).every((x) => valid("cpuMs", x?.cpuMs) && count(x?.requests)) ||
        !["requests", "cpuMs"].every((k) =>
          close(
            row[k],
            Object.values(row.routes).reduce((a, v) => a + v[k], 0),
          ),
        ) ||
        (row.requests === 0 && !["idle", "jobIdle"].includes(s))
      ) {
        UNKNOWN.push(s);
        continue;
      }
      if (row.failures) INVESTIGATE.push(s + " failures");
      keys.forEach((k, i) => {
        if (row[k] > limits[i]) BLOCK.push(s + " " + k + " cap");
      });
    }
    const [a, b, c] = rows;
    if (!a || !b) continue;
    keys.forEach((k, i) => compare(s + " " + k, a[k], b[k], c?.[k], noise[i]));
    for (const [route, v] of Object.entries(b.routes ?? {})) {
      for (const k of ["cpuMs", "requests"])
        compare(
          s + " " + route + " " + k,
          a.routes?.[route]?.[k] ?? 0,
          v?.[k],
          c?.routes?.[route]?.[k],
          k === "cpuMs" ? 50 : 1,
        );
    }
  }
  INVESTIGATE.push(...regressions);
  const status = Object.keys(issues).find((k) => issues[k].length) ?? "PASS";
  return { status, reasons: [...new Set(Object.values(issues).flat())] };
}
