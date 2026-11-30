/**
 * Upload a TEST version of the Worker (never deployed), always with a tag and
 * a message, so `wrangler versions list` says what each one is.
 *
 *   npm run upload:cf                   locally, after `npm run build:cf`
 *   non-production deploy command       in Workers Builds settings
 *
 * The branch and commit come from Workers Builds, or from git.
 */
import { execFileSync, spawnSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const branch = process.env.WORKERS_CI_BRANCH || git("rev-parse", "--abbrev-ref", "HEAD");
const sha = (process.env.WORKERS_CI_COMMIT_SHA || git("rev-parse", "HEAD")).slice(0, 7);
// Cloudflare limits: tag 25 characters, message 100.
const tag = `test-${sha}`.slice(0, 25);
const message = `TEST ${branch}@${sha}: ${git("log", "-1", "--format=%s")}`.slice(0, 100);
console.log(`[upload] ${tag} | ${message}`);
if (process.argv.includes("--dry-run")) process.exit(0);
process.exit(spawnSync("npx", ["opennextjs-cloudflare", "upload", "--", "--tag", tag, "--message", message], { stdio: "inherit" }).status ?? 1);
