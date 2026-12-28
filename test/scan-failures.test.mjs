// Regression tests for the v1.14 "fewer failed scans" work. Pure helpers are
// tested directly; scan.mjs and the pip install path are driven end to end with
// a fake `snyk` on PATH, so no Docker, network or Snyk token is needed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  npmInstallAttempts, parseRequiresPython, pickPythonVersion, detectPythonRequirement, venvPathFor,
  isTransientError, isEnvFailure, isNotApplicableError, withRetry, buildScaPlan, mergeScaResults, isEmptyScaResult, describeScaResult,
  scoreOrNull, installPythonDeps, SKIP_DIRS,
} from "../docker/lib.mjs";
import { classifyGitError, summarizeCloneError, resultNotes, resultStatus, resultToCsvRow } from "../report.mjs";
import { isCacheable, hasRetryableProblem, lookup, makeEntry, cacheKey } from "../cache.mjs";
import { createLimiter } from "../cli.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.join(HERE, "..");
const tmp = (p = "asc-") => mkdtempSync(path.join(os.tmpdir(), p));
const ZERO = { critical: 0, high: 0, medium: 0, low: 0 };

// ---- 1. python on PATH ----------------------------------------------------
test("Dockerfile installs a `python` command (snyk's pip/poetry scans call `python`, not python3)", () => {
  assert.match(readFileSync(path.join(ROOT, "Dockerfile"), "utf8"), /python-is-python3/);
});

// ---- 2. venv lives outside the repo ---------------------------------------
test("venvPathFor: venvs live under /work/venvs, never inside the repo checkout", () => {
  assert.equal(venvPathFor("/work/repo", "/work/repo", "/work"), "/work/venvs/root");
  assert.equal(venvPathFor("/work/repo", "/work/repo/services/api", "/work"), "/work/venvs/services__api");
  assert.ok(!venvPathFor("/work/repo", "/work/repo/x", "/work").startsWith("/work/repo"));
  assert.ok(SKIP_DIRS.has(".snyk-venv"), "a stale in-repo venv is still skipped");
});

test("installPythonDeps: creates the venv outside the repo and reports it to the scan stage", () => {
  const work = tmp();
  const repo = path.join(work, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, "requirements.txt"), "# nothing to install\n");
  const old = process.env.WORK_DIR;
  process.env.WORK_DIR = work;
  try {
    const ctx = { pythonEnvs: [] };
    const warnings = installPythonDeps(repo, () => {}, ctx);
    assert.deepEqual(warnings, []);
    assert.equal(ctx.pythonEnvs.length, 1);
    assert.equal(ctx.pythonEnvs[0].venv, path.join(work, "venvs", "root"));
    assert.ok(existsSync(path.join(work, "venvs", "root", "bin", "python")));
    assert.ok(!existsSync(path.join(repo, ".snyk-venv")), "nothing is created inside the repo");
  } finally {
    old === undefined ? delete process.env.WORK_DIR : (process.env.WORK_DIR = old);
  }
});

// ---- 3. snyk uses the venv -------------------------------------------------
test("buildScaPlan: pip projects get their own venv python; the rest use --all-projects --skip-unresolved", () => {
  const none = buildScaPlan([]);
  assert.equal(none.length, 1);
  assert.deepEqual(none[0].args, ["test", "--all-projects", "--exclude=.snyk-venv", "--skip-unresolved", "--json"]);
  const plan = buildScaPlan([{ dir: "api", venv: "/work/venvs/api" }]);
  assert.equal(plan.length, 2);
  assert.match(plan[0].args.join(" "), /--exclude=\.snyk-venv,requirements\.txt/);
  assert.equal(plan[1].cwd, "api");
  assert.ok(plan[1].args.includes("--command=/work/venvs/api/bin/python"));
  assert.ok(plan[1].args.includes("--file=requirements.txt") && plan[1].args.includes("--skip-unresolved"));
});

test("mergeScaResults: any success wins; 'nothing to scan' is not an error; all-real-failures is", () => {
  const good = { raw: [{ vulnerabilities: [] }], error: null };
  const na = { raw: null, error: "Could not detect supported target files in /work/repo." };
  const bad = { raw: null, error: "Failed to get dependencies for all 1 potential projects." };
  assert.equal(mergeScaResults([good, na]).error, null);
  assert.equal(mergeScaResults([good, na]).partialErrors.length, 0);
  assert.deepEqual(mergeScaResults([good, bad]).partialErrors, [bad.error]);
  const onlyNa = mergeScaResults([na]);
  assert.equal(onlyNa.notApplicable, true);
  assert.equal(onlyNa.error, null);
  assert.match(mergeScaResults([na, bad]).error, /Failed to get dependencies/);
  assert.equal(mergeScaResults([good, good]).raw.length, 2);
});

// ---- 4. python version -----------------------------------------------------
test("pickPythonVersion: system 3.11 when it fits, otherwise the lowest candidate that does", () => {
  assert.equal(pickPythonVersion({}), null);
  assert.equal(pickPythonVersion({ requiresPython: ">=3.9" }), null);
  assert.equal(pickPythonVersion({ requiresPython: ">=3.12" }), "3.12");
  assert.equal(pickPythonVersion({ requiresPython: ">=3.7,<3.11" }), "3.9");
  assert.equal(pickPythonVersion({ requiresPython: "~=3.10" }), null);
  assert.equal(pickPythonVersion({ pinned: "3.10.4" }), "3.10");
  assert.equal(pickPythonVersion({ pinned: "3.11.2" }), null);
  assert.equal(pickPythonVersion({ requiresPython: ">=3.14" }), null, "unsatisfiable -> fall back to system python");
  assert.deepEqual(parseRequiresPython(">=3.7.1, <3.11"), [{ op: ">=", ver: "3.7" }, { op: "<", ver: "3.11" }]);
});

test("detectPythonRequirement: reads .python-version, runtime.txt and pyproject requires-python", () => {
  const d = tmp();
  writeFileSync(path.join(d, ".python-version"), "3.10.8\n");
  assert.equal(detectPythonRequirement(d).pinned, "3.10.8");
  const e = tmp();
  writeFileSync(path.join(e, "runtime.txt"), "python-3.9.18\n");
  assert.equal(detectPythonRequirement(e).pinned, "3.9.18");
  const f = tmp();
  writeFileSync(path.join(f, "pyproject.toml"), '[project]\nrequires-python = ">=3.12"\n');
  assert.equal(detectPythonRequirement(f).requiresPython, ">=3.12");
});

// ---- 5. retry transient failures -------------------------------------------
test("isTransientError: network/service hiccups yes, repo problems no", () => {
  for (const m of ["net/http: TLS handshake timeout", "unexpected EOF", "read ECONNRESET", "HTTP 429 Too Many Requests", "502 Bad Gateway", "connect ETIMEDOUT"]) {
    assert.equal(isTransientError(m), true, m);
  }
  for (const m of ["Snyk was unable to find supported files.", "Failed to get dependencies for all 1 potential projects.", ""]) {
    assert.equal(isTransientError(m), false, m);
  }
});

test("withRetry: retries a transient error then succeeds, with exponential backoff", async () => {
  const delays = [];
  let n = 0;
  const r = await withRetry(async () => (++n < 3 ? { raw: null, error: "net/http: TLS handshake timeout" } : { raw: { ok: 1 }, error: null }), {
    baseMs: 1000, sleep: async (ms) => delays.push(ms), jitter: () => 0.5,
  });
  assert.equal(r.error, null);
  assert.equal(r.attempts, 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test("withRetry: does not retry a non-transient error, and gives up after `attempts`", async () => {
  let n = 0;
  const hard = await withRetry(async () => (++n, { raw: null, error: "Snyk was unable to find supported files." }), { sleep: async () => {} });
  assert.equal(n, 1);
  assert.equal(hard.attempts, 1);
  n = 0;
  const flaky = await withRetry(async () => (++n, { raw: null, error: "unexpected EOF" }), { attempts: 3, sleep: async () => {} });
  assert.equal(n, 3);
  assert.equal(flaky.error, "unexpected EOF");
});

test("createLimiter: never runs more than `limit` tasks at once", async () => {
  const limit = createLimiter(2);
  let active = 0, peak = 0;
  await Promise.all(Array.from({ length: 8 }, () => limit(async () => {
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
  })));
  assert.equal(peak, 2);
});

// ---- 6. cache ---------------------------------------------------------------
test("isCacheable: transient and sandbox-environment failures are never remembered", () => {
  const base = { repoUrl: "x", score: 9, coverage: { sca: true, sast: true } };
  assert.equal(isCacheable({ ...base, sast: { error: "net/http: TLS handshake timeout" } }), false);
  assert.equal(isCacheable({ ...base, sca: { error: "Could not find 'python' on your PATH. spawn python ENOENT" } }), false);
  assert.equal(isCacheable({ ...base, sca: { error: "Missing node_modules folder: we can't test without dependencies." } }), false);
  assert.equal(isCacheable({ ...base, sca: { partialErrors: ["unexpected EOF"] } }), false);
  assert.equal(isCacheable({ ...base, sca: {}, sast: {} }), true);
});

test("lookup: a failed or noisy result from an older tool version is retried; good results still hit", () => {
  const SHA = "a".repeat(40);
  const url = "https://github.com/a/b";
  const failed = { repoUrl: url, score: 0, coverage: { sca: false, sast: true }, sca: { error: "Something went wrong getting dependencies" }, sast: { issues: [] } };
  const noisy = { repoUrl: url, score: 0, coverage: { sca: true, sast: true }, sca: {}, sast: { issues: [{ file: ".snyk-venv/lib/python3.11/site-packages/x.py" }] } };
  const good = { repoUrl: url, score: 9, coverage: { sca: true, sast: true }, sca: {}, sast: { issues: [{ file: "src/app.py" }] } };
  const at = (result, version) => ({ [cacheKey(url)]: makeEntry(result, SHA, version) });
  assert.equal(lookup(at(failed, "1.13.0"), url, SHA, { version: "1.14.0" }), null);
  assert.equal(lookup(at(noisy, "1.13.0"), url, SHA, { version: "1.14.0" }), null);
  assert.ok(lookup(at(good, "1.13.0"), url, SHA, { version: "1.14.0" }));
  assert.ok(lookup(at(failed, "1.14.0"), url, SHA, { version: "1.14.0" }), "same version: failure is still cached");
  assert.equal(hasRetryableProblem(good), false);
  assert.equal(hasRetryableProblem({ error: "x" }), true);
});

// ---- 7/8. not-applicable + null score ---------------------------------------
test("isNotApplicableError: 'nothing to scan' messages, not real failures", () => {
  for (const m of ["Snyk was unable to find supported files.", "Could not detect supported target files in /work/repo. Please see our documentation", "no dependency manifests found in repo"]) {
    assert.equal(isNotApplicableError(m), true, m);
  }
  assert.equal(isNotApplicableError("Failed to get dependencies for all 1 potential projects."), false);
  assert.equal(isEnvFailure("Something went wrong getting dependencies"), true);
});

test("scoreOrNull: a scan that didn't cover the repo withholds the score instead of scoring 10 or 0", () => {
  assert.equal(scoreOrNull({ sca: true, sast: true }, ZERO, ZERO), 10);
  assert.equal(scoreOrNull({ sca: false, sast: true }, ZERO, ZERO), null);
  assert.equal(scoreOrNull({ sca: true, sast: false }, ZERO, { ...ZERO, high: 50 }), null);
});

test("reporting: null score shows n/a (never 0 or 10) and is explained; not-applicable is a note, not an error", () => {
  const incomplete = { repoUrl: "https://github.com/a/b", score: null, coverage: { sca: false, sast: true }, sca: { counts: ZERO, error: "boom" }, sast: { counts: ZERO } };
  assert.match(resultStatus(incomplete), /score n\/a/);
  assert.match(resultNotes(incomplete).join("|"), /score withheld/);
  assert.equal(resultToCsvRow(incomplete)[3], "");
  const na = { repoUrl: "https://github.com/a/b", score: 10, coverage: { sca: true, sast: true }, notApplicable: { sca: true, sast: false }, sca: { counts: ZERO }, sast: { counts: ZERO } };
  const notes = resultNotes(na).join("|");
  assert.match(notes, /SCA not applicable/);
  assert.doesNotMatch(notes, /did not run/);
  assert.equal(resultToCsvRow(na)[3], 10);
});

// ---- 9. npm fallbacks ---------------------------------------------------------
test("npmInstallAttempts: every package manager has a relaxed fallback after the strict install", () => {
  const npm = npmInstallAttempts({ hasLock: true });
  assert.deepEqual(npm[0], ["npm", ["ci", "--no-audit", "--no-fund"]]);
  assert.ok(npm[1][1].includes("--legacy-peer-deps") && npm[1][1].includes("--ignore-scripts"));
  assert.equal(npmInstallAttempts({}).at(0)[1][0], "install");
  const pnpm = npmInstallAttempts({ hasPnpmLock: true });
  assert.ok(pnpm[1][1].includes("--no-frozen-lockfile"));
  const yarn = npmInstallAttempts({ hasYarnLock: true });
  assert.ok(yarn[1][1].includes("--ignore-engines"));
});

// ---- 10. git diagnostics ---------------------------------------------------------
test("classifyGitError: missing/private vs network vs TLS vs rate limit", () => {
  assert.equal(classifyGitError("fatal: could not read Username for 'https://github.com': terminal prompts disabled").kind, "inaccessible");
  assert.equal(classifyGitError("fatal: repository 'https://github.com/x/y/' not found").kind, "inaccessible");
  assert.equal(classifyGitError("fatal: unable to access: Could not resolve host: github.com").kind, "network");
  assert.equal(classifyGitError("fatal: unable to access: SSL certificate problem: self-signed certificate").kind, "tls");
  assert.equal(classifyGitError("fatal: unable to access: The requested URL returned error: 503").kind, "server");
  assert.equal(classifyGitError("something else").kind, "unknown");
  assert.match(summarizeCloneError("fatal: unable to access 'x': Could not resolve host: github.com"), /network\/DNS/);
  assert.match(summarizeCloneError("fatal: repository 'https://github.com/x/y/' not found"), /^Cannot access repository/);
});

// ---- end to end: scan.mjs against a fake snyk ------------------------------------
function runScan({ pythonEnvs = [], fake }) {
  const work = tmp("asc-work-");
  const bin = tmp("asc-bin-");
  mkdirSync(path.join(work, "repo", "api"), { recursive: true });
  writeFileSync(path.join(work, "install-status.json"), JSON.stringify({ ok: true, warnings: [], pythonEnvs }));
  writeFileSync(path.join(bin, "fake.mjs"), fake);
  writeFileSync(path.join(bin, "snyk"), `#!/bin/sh\nexec node "${path.join(bin, "fake.mjs")}" "$@"\n`);
  chmodSync(path.join(bin, "snyk"), 0o755);
  const res = spawnSync("node", [path.join(ROOT, "docker", "scan.mjs"), "https://github.com/a/b"], {
    encoding: "utf8",
    env: { ...process.env, WORK_DIR: work, PATH: `${bin}:${process.env.PATH}`, SNYK_RETRY_BASE_MS: "1", COUNT_FILE: path.join(bin, "count") },
  });
  const countFile = path.join(bin, "count");
  const calls = existsSync(countFile) ? readFileSync(countFile, "utf8").trim().split("\n") : [];
  return { ...JSON.parse(res.stdout), _calls: calls };
}

const FAKE_OK = `
import { appendFileSync } from "node:fs";
const a = process.argv.slice(2);
appendFileSync(process.env.COUNT_FILE, a.join(" ") + "\\n");
if (a[0] === "code") { console.log(JSON.stringify({ runs: [{ tool: { driver: { rules: [] } }, results: [{ ruleId: "r", level: "error" }] }] })); }
else if (a.includes("--all-projects")) { console.log(JSON.stringify({ ok: false, error: "Could not detect supported target files in /work/repo." })); }
else { console.log(JSON.stringify({ vulnerabilities: [{ id: "V1", severity: "medium", title: "t", packageName: "p", version: "1" }], displayTargetFile: "requirements.txt" })); }
`;

test("scan.mjs: pip project is scanned with its venv python; all-projects 'nothing found' is not a failure", () => {
  const r = runScan({ pythonEnvs: [{ dir: "api", venv: "/work/venvs/api" }], fake: FAKE_OK });
  assert.deepEqual(r.coverage, { sca: true, sast: true });
  assert.equal(r.sca.counts.medium, 1);
  assert.equal(r.sast.counts.high, 1);
  assert.equal(typeof r.score, "number");
  const pip = r._calls.find((c) => c.includes("--file=requirements.txt"));
  assert.ok(pip && pip.includes("--command=/work/venvs/api/bin/python"), `pip scan used the venv python: ${r._calls}`);
  assert.ok(r._calls.some((c) => c.includes("--all-projects") && c.includes("--exclude=.snyk-venv,requirements.txt")));
});

test("scan.mjs: repo with nothing to scan gets score 10 and 'not applicable', not an error", () => {
  const fake = `console.log(JSON.stringify({ ok: false, error: process.argv[2] === "code" ? "Snyk was unable to find supported files." : "Could not detect supported target files in /work/repo." }));`;
  const r = runScan({ fake });
  assert.deepEqual(r.coverage, { sca: true, sast: true });
  assert.deepEqual(r.notApplicable, { sca: true, sast: true });
  assert.equal(r.score, 10);
  assert.equal(r.sca.error, undefined);
  assert.equal(r.sast.error, undefined);
});

test("scan.mjs: a transient SAST error is retried and then succeeds", () => {
  const fake = `
import { existsSync, writeFileSync } from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "code") {
  const flag = process.env.COUNT_FILE + ".sast";
  if (!existsSync(flag)) { writeFileSync(flag, "1"); console.log(JSON.stringify({ ok: false, error: "net/http: TLS handshake timeout" })); }
  else console.log(JSON.stringify({ runs: [{ tool: { driver: { rules: [] } }, results: [] }] }));
} else console.log(JSON.stringify({ vulnerabilities: [] }));`;
  const r = runScan({ fake });
  assert.equal(r.coverage.sast, true);
  assert.equal(r.score, 10);
});

test("scan.mjs: a real failure withholds the score (null), keeps the error, and records a provisional score", () => {
  const fake = `
const a = process.argv.slice(2);
if (a[0] === "code") console.log(JSON.stringify({ runs: [{ tool: { driver: { rules: [] } }, results: [] }] }));
else console.log(JSON.stringify({ ok: false, error: "Failed to get dependencies for all 1 potential projects. /work/repo/requirements.txt: Something went wrong getting dependencies" }));`;
  const r = runScan({ fake });
  assert.deepEqual(r.coverage, { sca: false, sast: true });
  assert.equal(r.score, null);
  assert.equal(r.provisionalScore, 10);
  assert.match(r.sca.error, /Something went wrong getting dependencies/);
  assert.equal(isCacheable(r), false, "environment-type failures are not cached");
});

// =============================================================================
// v1.14 follow-up: the three fixable install warnings
// =============================================================================
import { workspaceInfo, installNpmDeps, isPythonVersionError, newerPythonVersions } from "../docker/lib.mjs";

// A directory of fake CLIs (npm/pnpm/uv/pip...) that log every call to a file.
function fakeBin(scripts) {
  const bin = tmp("asc-fakebin-");
  const logFile = path.join(bin, "calls.log");
  for (const [name, body] of Object.entries(scripts)) {
    writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $PWD $*" >> "${logFile}"\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  }
  const calls = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n") : []);
  return { bin, calls };
}
function withPath(bin, fn) {
  const old = process.env.PATH;
  process.env.PATH = `${bin}:${old}`;
  try { return fn(); } finally { process.env.PATH = old; }
}
function writeJson(file, obj) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(obj));
}

// ---- B. "workspace:" dependencies need pnpm, installed once from the workspace root ----
test("workspaceInfo: detects workspace roots and the workspace: protocol", () => {
  const a = tmp();
  writeJson(path.join(a, "package.json"), { dependencies: { x: "workspace:*" } });
  assert.deepEqual(workspaceInfo(a), { isWorkspaceRoot: false, usesWorkspaceProtocol: true });
  const b = tmp();
  writeJson(path.join(b, "package.json"), { workspaces: ["apps/*"] });
  assert.deepEqual(workspaceInfo(b), { isWorkspaceRoot: true, usesWorkspaceProtocol: false });
  const c = tmp();
  writeJson(path.join(c, "package.json"), { devDependencies: { y: "^1.0.0" } });
  writeFileSync(path.join(c, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n");
  assert.deepEqual(workspaceInfo(c), { isWorkspaceRoot: true, usesWorkspaceProtocol: false });
  assert.deepEqual(workspaceInfo(tmp()), { isWorkspaceRoot: false, usesWorkspaceProtocol: false }, "no package.json is fine");
});

test("npmInstallAttempts: workspace: deps use pnpm (npm can't), unless the project is yarn", () => {
  const ws = npmInstallAttempts({ usesWorkspaceProtocol: true, hasLock: true });
  assert.equal(ws[0][0], "pnpm");
  assert.ok(ws[0][1].includes("--no-frozen-lockfile"));
  assert.equal(npmInstallAttempts({ usesWorkspaceProtocol: true, hasYarnLock: true })[0][0], "yarn");
  assert.equal(npmInstallAttempts({ usesWorkspaceProtocol: false })[0][0], "npm");
});

test("installNpmDeps: a monorepo installs once from its root; members are not installed on their own", () => {
  const repo = tmp();
  writeJson(path.join(repo, "package.json"), { workspaces: ["apps/*"] });
  writeJson(path.join(repo, "apps", "ui", "package.json"), { dependencies: { shared: "workspace:*" } });
  writeJson(path.join(repo, "apps", "api", "package.json"), { dependencies: { shared: "workspace:*" } });
  const { bin, calls } = fakeBin({ npm: "exit 0", pnpm: "exit 0" });
  const warnings = withPath(bin, () => installNpmDeps(repo, () => {}));
  assert.deepEqual(warnings, []);
  assert.equal(calls().length, 1, `one install only: ${calls()}`);
  assert.match(calls()[0], new RegExp(`^npm ${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} install`));
});

test("installNpmDeps: if the root install fails, members are still tried; a lone workspace: project uses pnpm", () => {
  const repo = tmp();
  writeJson(path.join(repo, "package.json"), { workspaces: ["apps/*"] });
  writeJson(path.join(repo, "apps", "ui", "package.json"), { dependencies: { shared: "workspace:*" } });
  const failRoot = fakeBin({ npm: `case "$PWD" in */apps/ui) exit 0;; *) echo boom >&2; exit 1;; esac`, pnpm: "exit 0" });
  const warnings = withPath(failRoot.bin, () => installNpmDeps(repo, () => {}));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^npm\[\.\]: boom/);
  assert.ok(failRoot.calls().some((c) => c.startsWith("pnpm ") && c.includes("/apps/ui")), `member installed with pnpm: ${failRoot.calls()}`);
});

// ---- G. retry a pip install that needs a newer Python -----------------------------
test("isPythonVersionError / newerPythonVersions", () => {
  assert.equal(isPythonVersionError("ERROR: No matching distribution found for numpy==2.5.3"), true);
  assert.equal(isPythonVersionError("ERROR: Could not find a version that satisfies the requirement aiohttp>=3.13.5 (from versions: none)"), true);
  assert.equal(isPythonVersionError("ERROR: ResolutionImpossible"), false);
  assert.deepEqual(newerPythonVersions(null), ["3.12", "3.13"]);
  assert.deepEqual(newerPythonVersions("3.9"), ["3.10", "3.11", "3.12", "3.13"]);
  assert.deepEqual(newerPythonVersions("3.13"), []);
});

// `uv venv` makes a venv whose pip only succeeds on python >= 3.12 (like numpy==2.5.3).
const FAKE_UV = `
case "$1" in
  --version) echo "uv 0.0"; exit 0;;
  venv)
    shift; ver=3.11; venv=""
    while [ $# -gt 0 ]; do case "$1" in --python) ver="$2"; shift 2;; --seed|--clear) shift;; *) venv="$1"; shift;; esac; done
    mkdir -p "$venv/bin"; echo "$ver" > "$venv/pyver"
    printf '#!/bin/sh\\nv=$(cat "%s/pyver")\\ncase "$v" in 3.12|3.13) exit 0;; *) echo "ERROR: No matching distribution found for numpy==2.5.3" >&2; exit 1;; esac\\n' "$venv" > "$venv/bin/pip"
    chmod +x "$venv/bin/pip"; exit 0;;
esac`;

test("installPythonDeps: a pin that needs Python 3.12+ is retried on a newer interpreter and succeeds cleanly", () => {
  const work = tmp();
  const repo = path.join(work, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, "requirements.txt"), "numpy==2.5.3\n");
  const { bin, calls } = fakeBin({ uv: FAKE_UV });
  const old = process.env.WORK_DIR;
  process.env.WORK_DIR = work;
  try {
    const ctx = { pythonEnvs: [] };
    const warnings = withPath(bin, () => installPythonDeps(repo, () => {}, ctx));
    assert.deepEqual(warnings, [], "no install warning once the retry works");
    assert.equal(readFileSync(path.join(work, "venvs", "root", "pyver"), "utf8").trim(), "3.12");
    assert.equal(ctx.pythonEnvs.length, 1);
    const venvCalls = calls().filter((c) => c.startsWith("uv ") && c.includes(" venv "));
    assert.equal(venvCalls.length, 2, `3.11 first, then 3.12: ${venvCalls}`);
    assert.match(venvCalls[1], /--clear --python 3\.12/);
  } finally {
    old === undefined ? delete process.env.WORK_DIR : (process.env.WORK_DIR = old);
  }
});

test("installPythonDeps: tries 3.12 then 3.13; if none works the warning says which python it ended on", () => {
  const work = tmp();
  const repo = path.join(work, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, "requirements.txt"), "numpy==9.9.9\n");
  const never = FAKE_UV.replace("3.12|3.13) exit 0;;", "NEVER) exit 0;;");
  const { bin, calls } = fakeBin({ uv: never });
  const old = process.env.WORK_DIR;
  process.env.WORK_DIR = work;
  try {
    const warnings = withPath(bin, () => installPythonDeps(repo, () => {}, { pythonEnvs: [] }));
    assert.equal(calls().filter((c) => c.includes(" venv ")).length, 3, "3.11, 3.12, 3.13");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /numpy==9\.9\.9.*\(on python 3\.13\)/);
  } finally {
    old === undefined ? delete process.env.WORK_DIR : (process.env.WORK_DIR = old);
  }
});

test("installPythonDeps: a non-version pip error (ResolutionImpossible) is NOT retried on other pythons", () => {
  const work = tmp();
  const repo = path.join(work, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, "requirements.txt"), "a==1\n");
  const conflict = FAKE_UV.replace("No matching distribution found for numpy==2.5.3", "ERROR: ResolutionImpossible: conflicting dependencies").replace("3.12|3.13) exit 0;;", "NEVER) exit 0;;");
  const { bin, calls } = fakeBin({ uv: conflict });
  const old = process.env.WORK_DIR;
  process.env.WORK_DIR = work;
  try {
    const warnings = withPath(bin, () => installPythonDeps(repo, () => {}, { pythonEnvs: [] }));
    assert.equal(calls().filter((c) => c.includes(" venv ")).length, 1, "no retry");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /ResolutionImpossible/);
  } finally {
    old === undefined ? delete process.env.WORK_DIR : (process.env.WORK_DIR = old);
  }
});

// ---- E. poetry ------------------------------------------------------------------------
test("Dockerfile installs poetry for poetry projects", () => {
  assert.match(readFileSync(path.join(ROOT, "Dockerfile"), "utf8"), /uv tool install poetry/);
});

test("installPythonDeps: a missing poetry binary is not a warning when poetry.lock is there for Snyk to read", () => {
  const work = tmp();
  const repo = path.join(work, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, "pyproject.toml"), "[tool.poetry]\nname='x'\n");
  writeFileSync(path.join(repo, "poetry.lock"), "# lock\n");
  const empty = tmp("asc-nopoetry-");
  const old = process.env.PATH;
  const logs = [];
  process.env.PATH = empty; // no poetry, no uv, nothing
  try {
    const warnings = installPythonDeps(repo, (m) => logs.push(m), { pythonEnvs: [] });
    assert.deepEqual(warnings, []);
    assert.ok(logs.some((l) => /poetry not available; scanning poetry\.lock/.test(l)));
  } finally {
    process.env.PATH = old;
  }
});

test("installPythonDeps: poetry failing for a real reason is still reported", () => {
  const work = tmp();
  const repo = path.join(work, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, "pyproject.toml"), "[tool.poetry]\nname='x'\n");
  writeFileSync(path.join(repo, "poetry.lock"), "# lock\n");
  const { bin } = fakeBin({ poetry: 'echo "SolverProblemError" >&2; exit 1' });
  const warnings = withPath(bin, () => installPythonDeps(repo, () => {}, { pythonEnvs: [] }));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^poetry\[\.\]: .*SolverProblemError/);
});

// ---- 16. pip venv run falls back to a no-venv run ---------------------------
test("buildScaPlan: each venv pip run carries a no-venv fallback for the same requirements.txt", () => {
  const plan = buildScaPlan([{ dir: "api", venv: "/work/venvs/api" }]);
  const fb = plan[1].fallback;
  assert.ok(fb, "fallback present");
  assert.equal(fb.cwd, "api");
  assert.ok(fb.args.includes("--file=requirements.txt") && fb.args.includes("--skip-unresolved"));
  assert.ok(!fb.args.some((a) => a.startsWith("--command")), "no venv python in the fallback");
  assert.equal(buildScaPlan([])[0].fallback, undefined);
});

// ---- 17. an empty venv result is not a clean scan -----------------------------
test("isEmptyScaResult: only results that report 0 dependencies and 0 vulnerabilities are empty", () => {
  assert.equal(isEmptyScaResult(null), false);
  assert.equal(isEmptyScaResult({ dependencyCount: 0, vulnerabilities: [] }), true);
  assert.equal(isEmptyScaResult([{ dependencyCount: 0, vulnerabilities: [] }, { dependencyCount: 0 }]), true);
  assert.equal(isEmptyScaResult({ dependencyCount: 12, vulnerabilities: [] }), false);
  assert.equal(isEmptyScaResult({ dependencyCount: 0, vulnerabilities: [{ id: "x" }] }), false);
  assert.equal(isEmptyScaResult({ vulnerabilities: [] }), false, "no dependencyCount reported: not assumed empty");
  assert.match(describeScaResult([{ dependencyCount: 3, vulnerabilities: [{}, {}] }]), /projects=1 dependencies=3 vulnerabilities=2/);
});

// ---- 18. requirement counting and one-line errors -----------------------------
test("countRequirements ignores comments, blanks and option lines; oneLineError keeps the whole message", async () => {
  const { countRequirements, oneLineError } = await import("../docker/lib.mjs");
  assert.equal(countRequirements("# c\n\nnumpy==2.5.3\n-r other.txt\n--index-url x\nflask>=3 # inline\n"), 2);
  assert.equal(countRequirements(""), 0);
  assert.equal(oneLineError("a\n  b\nc"), "a | b | c");
  assert.equal(oneLineError("x".repeat(5000)).length, 1500);
});

// ---- 19. debug output is filtered before it is logged -------------------------
test("summarizeSnykDebug keeps failure lines and drops anything credential-like", async () => {
  const { summarizeSnykDebug } = await import("../docker/lib.mjs");
  const text = ["noise line", "pip error: Required packages missing: numpy", "Authorization: token abc123", "using python /work/venvs/x/bin/python failed", "has secret-xyz in it with error"].join("\n");
  const out = summarizeSnykDebug(text, "secret-xyz");
  assert.match(out, /Required packages missing: numpy/);
  assert.match(out, /python .* failed/);
  assert.doesNotMatch(out, /abc123|secret-xyz|noise/);
  assert.ok(summarizeSnykDebug("error ".repeat(2000)).length <= 3500);
});

// ---- 20. uv interpreters live on the shared volume -----------------------------
test("installPythonDeps points UV_PYTHON_INSTALL_DIR at the shared work volume", () => {
  const work = tmp("work-");
  const repo = tmp("repo-");
  const saved = { W: process.env.WORK_DIR, U: process.env.UV_PYTHON_INSTALL_DIR };
  try {
    process.env.WORK_DIR = work;
    delete process.env.UV_PYTHON_INSTALL_DIR;
    installPythonDeps(repo, () => {}, { pythonEnvs: [] });
    assert.equal(process.env.UV_PYTHON_INSTALL_DIR, path.join(work, "uv-python"));
    process.env.UV_PYTHON_INSTALL_DIR = "/custom";
    installPythonDeps(repo, () => {}, { pythonEnvs: [] });
    assert.equal(process.env.UV_PYTHON_INSTALL_DIR, "/custom", "an explicit setting is kept");
  } finally {
    for (const [k, v] of [["WORK_DIR", saved.W], ["UV_PYTHON_INSTALL_DIR", saved.U]]) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});
