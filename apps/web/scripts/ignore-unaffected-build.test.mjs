import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./ignore-unaffected-build.mjs", import.meta.url));

test("compares the entire range from the last successful deployment", { timeout: 15_000 }, () => {
  const cwd = mkdtempSync(join(tmpdir(), "dayframe-vercel-ignore-"));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (path) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), path + "\n");
    git("add", path);
    git("commit", "-qm", path);
    return git("rev-parse", "HEAD");
  };
  const decide = (base, head, overrides) => spawnSync(process.execPath, [script], {
    cwd: join(cwd, "apps/web"),
    env: {
      ...process.env,
      VERCEL_GIT_PROVIDER: "github",
      VERCEL_GIT_PREVIOUS_SHA: base,
      VERCEL_GIT_COMMIT_SHA: head,
      DAYFRAME_FORCE_WEB_BUILD: "",
      ...overrides
    }
  }).status;

  try {
    git("init", "-q");
    git("config", "user.name", "Build fixture");
    git("config", "user.email", "build@example.test");
    git("config", "commit.gpgsign", "false");
    const initial = commit("apps/web/index.ts");
    commit("apps/mobile/index.ts");
    const docs = commit("docs/plan.md");
    assert.equal(decide(initial, docs), 0);
    assert.equal(decide(initial, docs, { DAYFRAME_FORCE_WEB_BUILD: "1" }), 1);
    assert.equal(decide(initial, docs, { VERCEL_GIT_PROVIDER: "" }), 1);
    assert.equal(decide("", docs), 1);
    assert.equal(decide("a".repeat(40), docs), 1);
    assert.equal(decide(docs, docs), 1);

    commit("packages/shared/index.ts");
    const grouped = commit("apps/mobile/screen.ts");
    assert.equal(decide(docs, grouped), 1);

    const lockfile = commit("package-lock.json");
    assert.equal(decide(grouped, lockfile), 1);

    git("mv", "apps/mobile/screen.ts", "apps/web/screen.ts");
    git("commit", "-qm", "Move to the web");
    assert.equal(decide(lockfile, git("rev-parse", "HEAD")), 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("keeps the Git history Vercel needs for the comparison", () => {
  const ignored = readFileSync(new URL("../../../.vercelignore", import.meta.url), "utf8").split("\n").map((line) => line.trim());
  assert.equal(ignored.some((line) => /^\/?(\*\*\/)?\.git(\/.*)?$/.test(line)), false);
});
