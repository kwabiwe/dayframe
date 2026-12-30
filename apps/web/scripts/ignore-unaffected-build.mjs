import { spawnSync } from "node:child_process";

// Vercel treats 0 as "skip" and 1 as "build". Any missing or unverified input makes it build.
const { DAYFRAME_FORCE_WEB_BUILD, VERCEL_GIT_COMMIT_SHA: head, VERCEL_GIT_PREVIOUS_SHA: base, VERCEL_GIT_PROVIDER } = process.env;
const sha = /^[a-f0-9]{40}$/i;
const build = (reason) => {
  console.log(`Building: ${reason}`);
  process.exit(1);
};
if (DAYFRAME_FORCE_WEB_BUILD === "1" || VERCEL_GIT_PROVIDER !== "github" ||
    !base || !head || !sha.test(base) || !sha.test(head)) {
  build("forced, or no previous GitHub deployment to compare with");
}

const git = (args) => spawnSync("git", args, { encoding: "utf8" });
const checkout = git(["rev-parse", "HEAD"]);
// Vercel applies .vercelignore before this runs, so that file must never list .git.
if (checkout.status !== 0) build("Git history is unavailable");
if (checkout.stdout.trim() !== head ||
    git(["merge-base", "--is-ancestor", base, head]).status !== 0) {
  build("the last deployment is not in the cloned history");
}

const previousDeployment = git(["diff", "--name-only", "-z", "--no-renames", base, head, "--", ":/"]);
if (previousDeployment.status !== 0) build("the changes could not be read");

const paths = previousDeployment.stdout.split("\0").filter(Boolean);
const ignored = (path) =>
  path.startsWith("apps/mobile/") ||
  path.startsWith("docs/") ||
  path === "README.md" ||
  path === "AGENTS.md" ||
  (path.startsWith(".codex/reference/") && path.endsWith(".md"));
const affected = paths.find((path) => !ignored(path));
if (!paths.length || affected) build(affected ? `${affected} changed` : "no changes to compare");
console.log("Skipping: only mobile or documentation files changed");
