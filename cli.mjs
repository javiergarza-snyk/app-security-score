#!/usr/bin/env node
// app-security-score CLI
//
// Scores a public GitHub repo (or a local clone of one) 0-10 on security posture
// using Snyk SCA (`snyk test`) + SAST (`snyk code test`). The target repo is
// installed, built, and scanned entirely inside ephemeral Docker containers —
// its build tooling never touches this machine's filesystem.
//
// Two-stage isolation:
//   stage 1 (install): clone (or copy-in, for a local target) + npm/pip/uv
//                       install, NO credentials in scope.
//   stage 2 (scan):     snyk test + snyk code test, SNYK_TOKEN only injected here.
// A fresh Docker volume is created per run and destroyed afterward; nothing from
// the target repo ever touches the host disk. A local target is never
// bind-mounted — it's copied into the ephemeral volume with `docker cp`, a
// one-time snapshot copy, so the repo's own install/build scripts still only
// ever run against the in-container copy.
//
// Multiple targets run concurrently (up to CONCURRENCY at a time — override
// with SCORE_CONCURRENCY). Each target's own progress/diagnostic lines are
// buffered and flushed as one block right when that target finishes, so
// concurrent runs don't interleave into unreadable output.
//
// Usage:
//   SNYK_TOKEN=xxxx node cli.mjs <repo-url|local-path> [<repo-url|local-path> ...]
//   SNYK_TOKEN=xxxx node cli.mjs --rebuild <repo-url>   # force image rebuild
//   SNYK_TOKEN=xxxx node cli.mjs --force <repo-url>     # ignore the scan cache
//   SNYK_TOKEN=xxxx node cli.mjs --brief --file repos.txt  # only repo name + score per line
// Repos already scanned at the same commit are skipped (reports/scan-cache.json).
//   SNYK_TOKEN=xxxx node cli.mjs --file repos.txt       # one target per line; also
//                                                       # writes reports/scores-<time>.csv

import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SKIP_DIRS } from "./docker/lib.mjs";
import {
  parseTargetsFile, resultNotes, displayCounts, toCsv, toBriefCsv, summarizeCloneError,
  normalizeGithubUrl, shortName, summaryLine, resultStatus, pickConcurrency, isRepoMissingError, classifyGitError,
} from "./report.mjs";
import { createLiveTable } from "./live.mjs";
import { loadCache, saveCache, remember, lookup, isCacheable, makeEntry, cachedNote } from "./cache.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPORTS_DIR = path.join(HERE, "reports");
const IMAGE = "app-security-score:latest";
const CACHE_FILE = path.join(REPORTS_DIR, "scan-cache.json");
const TOOL_VERSION = JSON.parse(readFileSync(path.join(HERE, "package.json"), "utf8")).version;

const DOCKER_HARDENING = [
  "--rm",
  "--network", "bridge",
  "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges:true",
  "--pids-limit", "512",
  "--memory", "3g",
];

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

// A target is "local" if it isn't a URL (no scheme like https:// or git@host:)
// and it actually exists as a directory on this machine.
export function isLocalTarget(target) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target) || /^[\w.-]+@[\w.-]+:/.test(target)) return false;
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function checkPrereqs(token) {
  if (!token) {
    fail(
      "SNYK_TOKEN is not set. Generate a personal API token at https://app.snyk.io/account " +
        "and run: export SNYK_TOKEN=<token>"
    );
  }
  const ver = spawnSync("docker", ["--version"], { encoding: "utf8" });
  if (ver.status !== 0) fail("docker CLI not found. Install Docker Desktop first.");
  const info = spawnSync("docker", ["info"], { encoding: "utf8" });
  if (info.status !== 0) fail("Docker daemon is not running. Start Docker Desktop and try again.");
}

function ensureImage(rebuild) {
  const exists = spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0;
  if (exists && !rebuild) return;
  console.error(`[docker] building ${IMAGE}...`);
  const build = spawnSync("docker", ["build", "-t", IMAGE, "-f", path.join(HERE, "Dockerfile"), HERE], {
    stdio: "inherit",
  });
  if (build.status !== 0) fail("docker build failed");
}

// Async replacement for spawnSync so multiple targets' docker commands can
// genuinely run concurrently (spawnSync blocks the whole event loop, which
// would serialize "concurrent" targets the moment any one of them shells out).
// stdout/stderr are captured rather than inherited — the caller decides when
// to surface them, so concurrent targets' output doesn't interleave.
export function run(cmd, args, { env, input, timeoutMs, onTimeout } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer = null;
    const settle = (status) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        status,
        stdout,
        stderr,
        error: timedOut ? new Error(`command timed out after ${timeoutMs}ms`) : undefined,
      });
    };
    timer = timeoutMs
      ? setTimeout(async () => {
          timedOut = true;
          // SIGTERM to a `docker run` client is forwarded to the container's PID 1,
          // which (no init, no handler) ignores it, so the run never ends. Kill the
          // container itself, then the client; don't wait on the client forever.
          try { await onTimeout?.(); } catch { /* best effort */ }
          child.kill("SIGKILL");
          setTimeout(() => settle(null), 5_000).unref?.();
        }, timeoutMs)
      : null;

    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      settled = true;
      resolve({ status: null, stdout, stderr, error });
    });
    child.on("close", (status) => settle(status));

    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

// Copies a local directory into the ephemeral volume (never a bind mount) so
// stage 1 can install/build it exactly like a freshly cloned repo. Streams a
// tar archive through `docker cp -` rather than `docker cp <src> <dest>`
// directly for two reasons: (1) it lets us --exclude vendored/build dirs
// (node_modules, .venv, etc.) so a pre-existing local install doesn't get
// dragged in — those directories can carry host-user file ownership that the
// hardened (--cap-drop ALL) install/scan containers can't rmdir/rewrite, and
// (2) a fresh install inside the sandbox is what we want anyway, matching
// what a freshly cloned repo would look like.
async function copyLocalIntoVolume(localPath, volume, log) {
  const helper = `app-security-score-copy-${randomUUID()}`;
  const mkdirRepo = await run("docker", ["run", "--rm", "-v", `${volume}:/work`, IMAGE, "mkdir", "-p", "/work/repo"]);
  if (mkdirRepo.status !== 0) {
    return { ok: false, error: `failed to prepare volume: ${(mkdirRepo.stderr || "").trim()}` };
  }

  const create = await run("docker", ["create", "--name", helper, "-v", `${volume}:/work`, IMAGE, "true"]);
  if (create.status !== 0) {
    return { ok: false, error: `failed to create copy helper: ${(create.stderr || "").trim()}` };
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "app-security-score-"));
  const tarPath = path.join(tmpDir, "repo.tar");
  try {
    const excludeArgs = [...SKIP_DIRS].flatMap((d) => ["--exclude", d]);
    // macOS's bsdtar embeds AppleDouble/xattr metadata Linux tar can't read back;
    // strip it so the archive extracts cleanly inside the (Linux) container.
    const macArgs = process.platform === "darwin" ? ["--no-mac-metadata"] : [];
    const tar = await run(
      "tar",
      ["--no-xattrs", ...macArgs, "-cf", tarPath, ...excludeArgs, "-C", localPath, "."],
      { env: { COPYFILE_DISABLE: "1" } }
    );
    if (tar.status !== 0) {
      return { ok: false, error: `tar failed: ${(tar.stderr || "").trim()}` };
    }
    const cp = await run("docker", ["cp", "-", `${helper}:/work/repo`], { input: readFileSync(tarPath) });
    if (cp.status !== 0) {
      return { ok: false, error: `docker cp failed: ${(cp.stderr || "").trim()}` };
    }
    // Archived files keep the host user's uid/gid. The install/scan stages run
    // with --cap-drop ALL (no CAP_DAC_OVERRIDE), so container-root can't
    // write into a foreign-owned directory — normalize ownership to root here
    // (with a normal, non-hardened container) so it behaves like a fresh
    // `git clone`, which is always root-owned since root wrote it.
    const chown = await run("docker", ["run", "--rm", "-v", `${volume}:/work`, IMAGE, "chown", "-R", "root:root", "/work/repo"]);
    if (chown.status !== 0) {
      return { ok: false, error: `chown failed: ${(chown.stderr || "").trim()}` };
    }
    return { ok: true };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    await run("docker", ["rm", "-f", helper]);
  }
}

// Caps how many credentialed scans (snyk test + snyk code test) run at once, so a
// big batch doesn't hammer the Snyk API with 8 repos x 2 scans and trigger TLS
// timeouts / 429s. Installs and clones still use the full pool. SCORE_SCAN_CONCURRENCY
// overrides the default of 4.
export function createLimiter(limit) {
  let active = 0;
  const waiters = [];
  const release = () => {
    active--;
    waiters.shift()?.();
  };
  return async (fn) => {
    if (active >= limit) await new Promise((r) => waiters.push(r));
    active++;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}
// Wall-clock budgets per repo (seconds). Inside the containers they cap the install
// steps and each snyk run, so a slow repo ends with a partial result and a note
// rather than holding up the list. The host-side limits below are backstops that
// kill the container if it overruns anyway.
const INSTALL_BUDGET_MS = (Number(process.env.SCORE_INSTALL_BUDGET_SEC) || 150) * 1000;
const SCAN_BUDGET_MS = (Number(process.env.SCORE_SCAN_BUDGET_SEC) || 360) * 1000;
const CLONE_TIMEOUT_MS = 120_000;
const INSTALL_BACKSTOP_MS = CLONE_TIMEOUT_MS + INSTALL_BUDGET_MS + 30_000;
const SCAN_BACKSTOP_MS = SCAN_BUDGET_MS + 45_000;

const scanLimiter = createLimiter(Math.max(1, Number(process.env.SCORE_SCAN_CONCURRENCY) || 4));

async function scoreRepo(target, token, log, { cloneUrl, notes } = {}) {
  const local = isLocalTarget(target);
  const label = local ? path.resolve(target) : target;
  const volume = `app-security-score-${randomUUID()}`;
  log(`=== ${label}${local ? " (local)" : ""} ===`);
  const timings = {};
  await run("docker", ["volume", "create", volume]);

  try {
    if (local) {
      log("[local] copying repo into sandbox volume...");
      const copied = await copyLocalIntoVolume(label, volume, log);
      if (!copied.ok) return { repoUrl: label, error: copied.error, score: null };
    }

    log(`[stage 1/2] ${local ? "install" : "clone + install"} (no credentials)...`);
    const installName = `app-security-score-install-${randomUUID()}`;
    const t1 = Date.now();
    const install = await run(
      "docker",
      [
        "run", "--name", installName, ...DOCKER_HARDENING, "-v", `${volume}:/work`,
        "-e", `INSTALL_BUDGET_MS=${INSTALL_BUDGET_MS}`, "-e", `CLONE_TIMEOUT_MS=${CLONE_TIMEOUT_MS}`,
        IMAGE, "node", "/app/install.mjs", local ? "--local" : (cloneUrl ?? label),
      ],
      { timeoutMs: INSTALL_BACKSTOP_MS, onTimeout: () => run("docker", ["rm", "-f", installName]) }
    );
    timings.installMs = Date.now() - t1;
    log(`[time] stage 1 took ${Math.round(timings.installMs / 1000)}s`);
    if (install.stderr.trim()) log(install.stderr.trim());
    if (install.status !== 0 && install.error) {
      return { repoUrl: label, error: `stage1 failed: ${install.error.message}`, score: null };
    }
    if (install.status !== 0) {
      // install.mjs only exits non-zero when the clone itself failed (repo not
      // found, private, bad URL). Report git's own reason; stage 2 has nothing to scan.
      return { repoUrl: label, error: summarizeCloneError(install.stderr), score: null };
    }

    log("[stage 2/2] snyk test + snyk code test (credentialed)...");
    const scanName = `app-security-score-scan-${randomUUID()}`;
    const scan = await scanLimiter(async () => {
      const t2 = Date.now(); // starts when a scan slot is free, so queueing isn't counted
      const out = await run(
        "docker",
        [
          "run", "--name", scanName, ...DOCKER_HARDENING, "-v", `${volume}:/work`,
          "-e", "SNYK_TOKEN", "-e", `SCAN_BUDGET_MS=${SCAN_BUDGET_MS}`,
          IMAGE, "node", "/app/scan.mjs", label,
        ],
        { env: { SNYK_TOKEN: token }, timeoutMs: SCAN_BACKSTOP_MS, onTimeout: () => run("docker", ["rm", "-f", scanName]) }
      );
      timings.scanMs = Date.now() - t2;
      return out;
    });
    log(`[time] stage 2 took ${Math.round((timings.scanMs ?? 0) / 1000)}s`);
    if (scan.stderr.trim()) log(scan.stderr.trim());
    const stdout = (scan.stdout ?? "").trim();
    if (!stdout) {
      const why = scan.error ? scan.error.message : `exit ${scan.status}`;
      return { repoUrl: label, error: `stage2 produced no output (${why})`, score: null };
    }
    try {
      const parsed = JSON.parse(stdout);
      const withTimings = { ...parsed, timings };
      return notes?.length ? { ...withTimings, notes: [...notes, ...(parsed.notes ?? [])] } : withTimings;
    } catch {
      return { repoUrl: label, error: "stage2 output was not valid JSON", score: null };
    }
  } finally {
    await run("docker", ["volume", "rm", "-f", volume]);
  }
}

function printResult(result) {
  console.log(`\nRepo: ${result.repoUrl}`);
  if (result.error) {
    console.log(`  ERROR: ${result.error}`);
    return;
  }
  const code = displayCounts(result.sast.counts);
  const deps = displayCounts(result.sca.counts);
  console.log(`  First-party Code:  H:${code.H} M:${code.M} L:${code.L}`);
  console.log(`  Dependencies:      H:${deps.H} M:${deps.M} L:${deps.L}`);
  console.log(`  Score: ${result.score == null ? "n/a (a scan did not complete)" : `${result.score}/10`}`);

  const notes = resultNotes(result);
  if (notes.length) {
    console.log("  Notes:");
    for (const n of notes) console.log(`    - ${n}`);
  }
}

function persistReport(result) {
  mkdirSync(REPORTS_DIR, { recursive: true });
  const slug = result.repoUrl
    .replace(/^https?:\/\/github\.com\//, "")
    .replace(/\.git$/, "")
    .replace(/^\//, "")
    .replace(/\//g, "__");
  writeFileSync(path.join(REPORTS_DIR, `${slug}.json`), JSON.stringify(result, null, 2));
}

// Runs `worker` over `items` with at most `limit` in flight at once. Unlike
// Promise.all(items.map(worker)), this caps concurrency instead of launching
// everything at once, and each item is handled (here: logged + persisted) the
// moment it finishes rather than waiting for the whole batch.
export async function forEachWithConcurrency(items, limit, worker) {
  let next = 0;
  async function runNext() {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runNext));
}

// Pulls "--file <path>" out of argv. Returns the remaining args and the file path.
export function extractFileFlag(argv) {
  const rest = [];
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--file") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("--file requires a path: --file <file>");
      files.push(value);
      i++;
    } else if (argv[i].startsWith("--file=")) {
      files.push(argv[i].slice("--file=".length));
    } else {
      rest.push(argv[i]);
    }
  }
  return { rest, files };
}

// Cheap, unauthenticated "does this repo exist?" check run on the host before
// any Docker work: `git ls-remote` talks to the remote but clones nothing and
// runs no repo code. Host git config/credentials are ignored so the answer
// matches what the credential-less sandbox would see. Fail-open: only a
// definite "not found / needs auth" stops a target; TLS, DNS or timeout
// problems let it through to the sandbox, which has its own CA setup.
export function precheckRepo(cloneUrl, timeoutMs = 20_000) {
  return run("git", ["-c", "credential.helper=", "ls-remote", "--quiet", "--", cloneUrl, "HEAD"], {
    env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" },
    timeoutMs,
  }).then((r) => ({
    exists: !(r.status !== 0 && !r.error && isRepoMissingError(r.stderr)),
    reason: r.status !== 0 ? classifyGitError(r.stderr) : undefined,
    // `ls-remote ... HEAD` prints "<sha>\tHEAD"; the sha identifies the repo state.
    sha: r.status === 0 ? /^([0-9a-f]{40,64})\s+HEAD\s*$/m.exec(r.stdout)?.[1] : undefined,
  }));
}

function dockerMemBytes() {
  const r = spawnSync("docker", ["info", "--format", "{{.MemTotal}}"], { encoding: "utf8" });
  return Number(r.stdout) || 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const rebuild = argv.includes("--rebuild");
  const force = argv.includes("--force");
  const brief = argv.includes("--brief");
  let parsed;
  try {
    parsed = extractFileFlag(argv.filter((a) => a !== "--rebuild" && a !== "--force" && a !== "--brief"));
  } catch (err) {
    fail(err.message);
  }
  const unknownFlag = parsed.rest.find((a) => a.startsWith("--"));
  if (unknownFlag) fail(`unknown option ${unknownFlag}`);

  const fromFiles = [];
  for (const file of parsed.files) {
    try {
      fromFiles.push(...parseTargetsFile(file));
    } catch (err) {
      fail(`cannot read ${file}: ${err.message}`);
    }
  }
  const batch = parsed.files.length > 0;
  const targets = [...new Set([...fromFiles, ...parsed.rest])];
  if (targets.length === 0) {
    fail(
      batch
        ? `no repos found in ${parsed.files.join(", ")} (one URL or path per line; # for comments)`
        : "usage: node cli.mjs [--rebuild] [--force] [--brief] [--file <file>] <repo-url|local-path> [<repo-url|local-path> ...]"
    );
  }

  const token = process.env.SNYK_TOKEN;
  checkPrereqs(token);
  if (batch) {
    console.log(`Scanning ${targets.length} repo${targets.length === 1 ? "" : "s"}. This may take a few minutes.\n`);
  }

  // Results are kept in input order and the CSV is rewritten after every
  // finished repo, so a crash or Ctrl-C halfway through 40 repos keeps the rest.
  const results = new Array(targets.length);
  const csvPath = batch ? path.join(REPORTS_DIR, `scores-${timestamp()}.csv`) : null;
  if (csvPath) mkdirSync(REPORTS_DIR, { recursive: true });
  const briefCsvPath = brief && csvPath ? csvPath.replace(/\.csv$/, "-brief.csv") : null;
  const writeCsv = () => {
    if (!csvPath) return;
    writeFileSync(csvPath, toCsv(results.filter(Boolean)));
    if (briefCsvPath) writeFileSync(briefCsvPath, toBriefCsv(results.filter(Boolean)));
  };

  mkdirSync(REPORTS_DIR, { recursive: true });
  const cache = loadCache(CACHE_FILE);
  const maxAgeDays = Number(process.env.SCORE_CACHE_MAX_AGE_DAYS) || undefined;
  const byIndex = new Map();

  // On a terminal, show every repo up front and update each row in place.
  // Piped output, or a list taller than the screen, keeps plain ordered lines.
  const live =
    batch && process.stdout.isTTY && targets.length + 4 < (process.stdout.rows || 0)
      ? createLiveTable({
          labels: targets.map(
            (t, i) => `[${String(i + 1).padStart(String(targets.length).length)}/${targets.length}] ${shortName(t).padEnd(40)}`
          ),
        })
      : null;
  live?.start();
  const finish = (i, result, logLines = []) => {
    results[i] = result;
    if (live) {
      live.setDone(i, resultStatus(result, { brief }));
    } else if (batch) {
      // Printed the moment a repo finishes (the [n/total] prefix says which one it
      // is). Holding lines back to keep file order let one slow repo hide every
      // result after it. The CSV is still in input order.
      console.log(summaryLine(result, { index: i + 1, total: targets.length, brief }));
    } else {
      if (logLines.length) console.error(`\n${logLines.join("\n")}`);
      printResult(result);
    }
    persistReport(result);
    writeCsv();
    const p = byIndex.get(i);
    if (p?.sha && !p.cached && isCacheable(result)) {
      remember(cache, p.cloneUrl, makeEntry(result, p.sha, TOOL_VERSION));
      try {
        saveCache(CACHE_FILE, cache);
      } catch {
        // cache is an optimization; never fail a scan because it can't be saved
      }
    }
  };

  // Phase 1 — availability pre-check, all remote targets at once, before any
  // Docker work. Missing/private repos are reported immediately; a list that is
  // entirely bad never builds or starts a container.
  const plan = targets.map((t, i) => {
    if (isLocalTarget(t)) return { t, i, local: true };
    const norm = normalizeGithubUrl(t);
    return { t, i, cloneUrl: norm?.cloneUrl ?? t, notes: norm?.note ? [norm.note] : [] };
  });
  const toCheck = plan.filter((p) => !p.local && /^https?:\/\//i.test(p.cloneUrl));
  for (const p of plan) byIndex.set(p.i, p);
  const settled = new Set();
  let unavailable = 0;
  await forEachWithConcurrency(toCheck, 16, async (p) => {
    const { exists, sha, reason } = await precheckRepo(p.cloneUrl);
    if (!exists) {
      settled.add(p.i);
      unavailable++;
      finish(p.i, { repoUrl: p.t, error: `Cannot access repository (not found or private): ${reason?.message ?? "git reported no access"}`, score: null });
      return;
    }
    p.sha = sha;
    // Unchanged since an earlier scan: reuse that result, no sandbox needed.
    const hit = force ? null : lookup(cache, p.cloneUrl, sha, { maxAgeDays, version: TOOL_VERSION });
    if (hit) {
      p.cached = true;
      settled.add(p.i);
      const base = { ...hit.result, repoUrl: p.t };
      finish(
        p.i,
        base.error
          ? { ...base, error: `${base.error} [${cachedNote(hit)}]` } // earlier failure, repo unchanged: don't retry
          : { ...base, notes: [...p.notes, cachedNote(hit)] }
      );
    }
  });

  const queue = plan.filter((p) => !settled.has(p.i));
  if (queue.length > 0) {
    if (live) live.around(() => ensureImage(rebuild));
    else ensureImage(rebuild);
    const concurrency = pickConcurrency({
      envValue: process.env.SCORE_CONCURRENCY,
      batch,
      cpus: os.cpus().length,
      memBytes: batch ? dockerMemBytes() : 0,
    });

    // Phase 2 — scan the rest with a bounded worker pool.
    await forEachWithConcurrency(queue, concurrency, async (p) => {
      const lines = [];
      let result;
      live?.setRunning(p.i);
      try {
        result = await scoreRepo(p.t, token, (msg) => lines.push(msg), { cloneUrl: p.cloneUrl, notes: p.notes });
      } catch (err) {
        // One bad repo must not abort the rest of a 40-repo batch.
        result = { repoUrl: p.t, error: `unexpected error: ${err?.message ?? err}`, score: null };
      }
      finish(p.i, result, lines);
    });
  }

  live?.stop();
  if (batch || targets.length > 1) {
    const cachedCount = plan.filter((p) => p.cached).length;
    const failed = results.filter((r) => r?.error).length;
    const noSha = plan.filter((p) => !p.local && !p.cached && !p.sha && !results[p.i]?.error).length;
    console.log(
      `\nDone: ${targets.length} repos — ${targets.length - cachedCount - unavailable} scanned, ${cachedCount} from cache, ${failed} errors` +
        (noSha ? ` (${noSha} could not be cached: commit lookup unavailable)` : "")
    );
  }
  if (csvPath) console.log(`CSV written to ${csvPath}`);
  if (briefCsvPath) console.log(`Brief CSV written to ${briefCsvPath}`);
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Import-safe: pure helpers above (isLocalTarget) are unit-testable without
// running the CLI as a side effect.
if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  main().catch((err) => fail(err?.message ?? String(err)));
}
