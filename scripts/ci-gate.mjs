/**
 * THE DEPLOY GATE. Workers Builds deploys every push to main, so the only
 * place left to refuse a broken one is its build: `prebuild` runs this, and a
 * failure fails the build, which uploads and deploys nothing.
 *
 * On Workers Builds (WORKERS_CI=1) it runs typecheck, typecheck:worker, lint
 * and every verify:* script in package.json, so a new one is gated the day it
 * is added. Anywhere else it does nothing unless called with --force
 * (`npm run gate`): a local `next build` stays quick.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

if (process.env.WORKERS_CI !== "1" && !process.argv.includes("--force")) process.exit(0);

const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
const steps = [
  // next-env.d.ts and the route types are generated, not committed.
  ["next typegen", ["npx", "next", "typegen"]],
  ...["typecheck", "typecheck:worker", "lint", ...Object.keys(scripts).filter((s) => s.startsWith("verify:"))].map(
    (s) => [s, ["npm", "run", "-s", s]],
  ),
];

/**
 * Four lanes. Two checks wait out real printer windows for five minutes each;
 * one after the other they would near the build's 20-minute limit. The pool
 * rerun repeats scripts from the first lane, so it gets its own ports.
 */
const APART = { "verify:print-recurrence": {}, "verify:print-pool-regression": { VERIFY_PORT_OFFSET: "200" }, "verify:printer-pool": {} };
const live = new Set();
const started = Date.now();
/**
 * Set once a check has failed and the gate is stopping the rest. A check that
 * closes after this was stopped BY the gate (its test database included), so
 * it is reported as stopped, not as a second failure with a misleading log.
 */
let stopping = false;

function runStep([name, [command, ...args]], env = {}) {
  return new Promise((resolve, reject) => {
    const t = Date.now();
    let out = "";
    const child = spawn(command, args, { env: { ...process.env, ...env }, detached: true });
    live.add(child);
    const timer = setTimeout(() => process.kill(-child.pid, "SIGTERM"), 12 * 60_000);
    const keep = (d) => (out = (out + d).slice(-20_000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", (e) => keep(String(e)));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      live.delete(child);
      if (stopping && code !== 0) {
        console.log(`[gate] stopped ${name} (another check failed)`);
        return resolve();
      }
      console.log(`[gate] ${code === 0 ? "pass" : "FAIL"} ${name} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
      if (code === 0) return resolve();
      console.error(out.trimEnd().split("\n").slice(-60).join("\n"));
      reject(new Error(`${name} failed (${signal ?? `exit ${code}`})`));
    });
  });
}

const main = async () => {
  for (const step of steps.filter(([name]) => !APART[name])) await runStep(step);
};
try {
  await Promise.all([main(), ...steps.filter(([name]) => APART[name]).map((step) => runStep(step, APART[step[0]]))]);
} catch (err) {
  stopping = true;
  // SIGTERM, so a test database stops cleanly; then give it a moment.
  for (const child of live) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  await new Promise((r) => setTimeout(r, 2000));
  console.error(`[gate] ${err.message}. Nothing is deployed.`);
  process.exit(1);
}
console.log(`[gate] all ${steps.length} checks passed in ${Math.round((Date.now() - started) / 1000)}s`);
