import { spawnSync } from "node:child_process";

// Vercel treats 0 as "skip" and 1 as "build". Any missing or unverified input makes it build.
const { DAYFRAME_FORCE_WEB_BUILD, VERCEL_GIT_COMMIT_SHA: head, VERCEL_GIT_PREVIOUS_SHA: base, VERCEL_GIT_PROVIDER } = process.env;
const sha = /^[a-f0-9]{40}$/i;
if (DAYFRAME_FORCE_WEB_BUILD === "1" || VERCEL_GIT_PROVIDER !== "github" ||
    !base || !head || !sha.test(base) || !sha.test(head)) {
  process.exit(1);
}

const git = (args) => spawnSync("git", args, { encoding: "utf8" });
const checkout = git(["rev-parse", "HEAD"]);
if (checkout.status !== 0 || checkout.stdout.trim() !== head ||
    git(["merge-base", "--is-ancestor", base, head]).status !== 0) {
  process.exit(1);
}

const previousDeployment = git(["diff", "--name-only", "-z", "--no-renames", base, head, "--", ":/"]);
if (previousDeployment.status !== 0) process.exit(1);

const paths = previousDeployment.stdout.split("\0").filter(Boolean);
const ignored = (path) =>
  path.startsWith("apps/mobile/") ||
  path.startsWith("docs/") ||
  path === "README.md" ||
  path === "AGENTS.md" ||
  (path.startsWith(".codex/reference/") && path.endsWith(".md"));
process.exit(paths.length && paths.every(ignored) ? 0 : 1);
