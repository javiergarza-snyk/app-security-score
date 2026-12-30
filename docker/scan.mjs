#!/usr/bin/env node
// Stage 2 (credentialed): runs `snyk test` (SCA) + `snyk code test` (SAST) against
// the already-cloned, already-installed repo from stage 1. Only this stage ever
// sees SNYK_TOKEN. Prints exactly one JSON object to stdout; everything else to stderr.

import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import {
  runJsonAsync, createDeadline, tallySca, tallySast, computeScore, scoreOrNull, withRetry, buildScaPlan, mergeScaResults, isEmptyScaResult, describeScaResult, countRequirements, oneLineError, summarizeSnykDebug, isNotApplicableError,
} from "./lib.mjs";

const WORK_DIR = process.env.WORK_DIR ?? "/work";
const repoDir = path.join(WORK_DIR, "repo");
const repoUrl = process.argv[2] ?? "unknown";

function log(msg) {
  console.error(msg);
}

if (!existsSync(repoDir)) {
  console.log(JSON.stringify({ repoUrl, error: "stage1 (clone/install) never produced /work/repo", score: null }));
  process.exit(1);
}

let installStatus = { ok: true, warnings: [] };
const statusPath = path.join(WORK_DIR, "install-status.json");
if (existsSync(statusPath)) {
  try {
    installStatus = JSON.parse(readFileSync(statusPath, "utf8"));
  } catch {
    // ignore malformed status file, proceed with scan anyway
  }
}

// SCA and SAST are independent, so run them at the same time. Transient
// failures (TLS timeouts, EOF, 5xx/429) are retried with backoff.
log("[snyk] running `snyk test` (SCA) and `snyk code test` (SAST) in parallel...");
const scaPlan = buildScaPlan(installStatus.pythonEnvs);
// One wall-clock budget for the whole scan stage. A snyk run that outlives it is
// killed and reported as timed out (not retried); the other scan's result is kept.
const deadline = createDeadline(Number(process.env.SCAN_BUDGET_MS) || 360_000);
const snyk = (args, cwd) => runJsonAsync("snyk", args, cwd, { timeoutMs: deadline.remaining() });
const retry = { baseMs: Number(process.env.SNYK_RETRY_BASE_MS ?? 3000) };
const [scaRuns, sast] = await Promise.all([
  Promise.all(
    scaPlan.map(async (r) => {
      let res = await withRetry(() => snyk(r.args, path.join(repoDir, r.cwd)), retry);
      if (res.error) log(`[snyk] ${r.label}: ${oneLineError(res.error)} (attempt ${res.attempts})`);
      else log(`[snyk] ${r.label}: ${describeScaResult(res.raw)}`);
      // The generic "Failed to test pip project" hides the cause; re-run once with -d
      // and log only the diagnostic lines (credential-looking lines are dropped).
      if (res.error && r.fallback && !res.timedOut && !deadline.expired() && !isNotApplicableError(res.error)) {
        const dbg = await new Promise((resolve) => {
          const child = spawn("snyk", [...r.args.filter((a) => a !== "--json"), "-d"], { cwd: path.join(repoDir, r.cwd) });
          let out = "";
          const t = setTimeout(() => child.kill("SIGKILL"), Math.min(120_000, deadline.remaining()));
          child.stdout.on("data", (d) => (out += d));
          child.stderr.on("data", (d) => (out += d));
          child.on("close", () => { clearTimeout(t); resolve(out); });
          child.on("error", () => { clearTimeout(t); resolve(out); });
          child.stdin.end();
        });
        log(`[snyk-debug] ${r.label}: ${summarizeSnykDebug(dbg, process.env.SNYK_TOKEN) || "(no diagnostic lines)"}`);
      }
      // The venv run can "succeed" while testing nothing (empty/wrong environment).
      // Treat that like a failure and test the requirements file without the venv.
      const emptyVenvRun = !res.error && isEmptyScaResult(res.raw);
      if ((res.error && !isNotApplicableError(res.error) || emptyVenvRun) && r.fallback) {
        const fb = r.fallback;
        log(`[snyk] ${r.label} ${emptyVenvRun ? "tested nothing" : "failed"}; retrying without the venv (${fb.label})`);
        const res2 = await withRetry(() => snyk(fb.args, path.join(repoDir, fb.cwd)), retry);
        if (res2.error) log(`[snyk] ${fb.label}: ${oneLineError(res2.error)} (attempt ${res2.attempts})`);
        else log(`[snyk] ${fb.label}: ${describeScaResult(res2.raw)}`);
        // Keep the fallback only if it did better than an empty venv result.
        if (res2.raw && !(emptyVenvRun && isEmptyScaResult(res2.raw))) res = res2;
      }
      // A pip project whose requirements.txt lists packages but where nothing was
      // tested is a failed scan, not a clean one (the environment has no packages).
      if (r.fallback && res.raw && isEmptyScaResult(res.raw)) {
        let n = 0;
        try { n = countRequirements(readFileSync(path.join(repoDir, r.cwd, "requirements.txt"), "utf8")); } catch { /* unreadable: leave as is */ }
        if (n > 0) {
          log(`[snyk] ${r.label}: 0 of ${n} requirements were tested; treating as a failed scan`);
          res = { raw: null, error: `pip dependencies were not resolved: 0 of ${n} requirements tested (${r.cwd}/requirements.txt)`, attempts: res.attempts };
        }
      }
      return res;
    })
  ),
  withRetry(() => snyk(["code", "test", "--json"], repoDir), retry),
]);
if (sast.error) log(`[snyk] code: ${sast.error.split("\n")[0].slice(0, 200)} (attempt ${sast.attempts})`);

const sca = mergeScaResults(scaRuns);
const scaTally = tallySca(sca.raw);
const sastTally = tallySast(sast.raw);
const sastNotApplicable = Boolean(sast.error) && isNotApplicableError(sast.error);

// "Nothing to scan" (no manifests / no supported source files) is a result with
// zero findings, not a failed scan.
const coverage = {
  sca: !sca.error,
  sast: !sast.error || sastNotApplicable,
};
const score = scoreOrNull(coverage, scaTally.counts, sastTally.counts);

const result = {
  repoUrl,
  score,
  // What the score would have been had the missing scan found nothing; for
  // information only, never presented as the score.
  provisionalScore: computeScore(scaTally.counts, sastTally.counts),
  coverage,
  notApplicable: { sca: sca.notApplicable, sast: sastNotApplicable },
  installWarnings: installStatus.warnings ?? [],
  sca: { counts: scaTally.counts, issues: scaTally.issues, projects: scaTally.projects, error: sca.error ?? undefined, partialErrors: sca.partialErrors },
  sast: { counts: sastTally.counts, issues: sastTally.issues, error: sastNotApplicable ? undefined : sast.error },
};

console.log(JSON.stringify(result));
