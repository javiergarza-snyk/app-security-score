// Shared helpers used by both container stages (install.mjs, scan.mjs).
// Runs INSIDE the sandbox container only.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// ".snyk-venv" is where older versions put the pip virtualenv *inside* the repo;
// it is skipped so a leftover one can never be scanned as first-party code.
export const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "venv", "dist", "build", "vendor", ".snyk-venv"]);

// A wall-clock budget shared by every step of one stage. Steps ask it how much
// time is left instead of each using its own fixed timeout, so a repo with many
// manifests/requirements files cannot add up to an unbounded stage.
export function createDeadline(ms, now = Date.now) {
  const end = now() + ms;
  return {
    remaining: () => Math.max(0, end - now()),
    expired: () => now() >= end,
    // A per-step timeout, shortened to whatever is left (never 0, which spawnSync reads as "no timeout").
    cap: (stepMs) => Math.min(stepMs, Math.max(1, end - now())),
  };
}

// spawnSync that respects a deadline: skipped outright once the budget is spent,
// otherwise its timeout is capped to the time left. Killed with SIGKILL.
export function spawnBudgeted(deadline, cmd, args, opts = {}) {
  if (deadline?.expired()) {
    return { status: null, stdout: "", stderr: "", error: new Error("install time budget exhausted"), skipped: true };
  }
  const timeout = deadline ? deadline.cap(opts.timeout ?? 180_000) : opts.timeout;
  return spawnSync(cmd, args, { ...opts, timeout, killSignal: "SIGKILL" });
}

function walkFor(root, matcher, depth) {
  const found = [];
  const walk = (dir, remaining) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (matcher(entries)) found.push(dir);
    if (remaining <= 0) return;
    for (const e of entries) {
      if (e.isDirectory() && !SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), remaining - 1);
    }
  };
  walk(root, depth);
  return found;
}

export function findNpmManifestDirs(root, depth = 4) {
  return walkFor(root, (entries) => entries.some((e) => e.isFile() && e.name === "package.json"), depth);
}

export function findPipRequirementsDirs(root, depth = 4) {
  return walkFor(root, (entries) => entries.some((e) => e.isFile() && e.name === "requirements.txt"), depth);
}

export function findUvProjectDirs(root, depth = 4) {
  return walkFor(
    root,
    (entries) => entries.some((e) => e.isFile() && e.name === "pyproject.toml") &&
      entries.some((e) => e.isFile() && e.name === "uv.lock"),
    depth
  );
}

export function findPoetryProjectDirs(root, depth = 4) {
  return walkFor(
    root,
    (entries) => entries.some((e) => e.isFile() && e.name === "pyproject.toml") &&
      entries.some((e) => e.isFile() && e.name === "poetry.lock"),
    depth
  );
}

// The install commands to try, in order, for one npm/yarn/pnpm project. The
// first is the strict, reproducible install; the fallbacks relax peer-dependency
// and engine checks and skip lifecycle scripts, because snyk only needs the
// dependency tree on disk, not a working build.
export function npmInstallAttempts({ hasLock, hasYarnLock, hasPnpmLock, usesWorkspaceProtocol }) {
  // npm cannot resolve "workspace:*" dependencies (EUNSUPPORTEDPROTOCOL); pnpm and
  // yarn can, so a project that uses them is installed with pnpm even without a lockfile.
  if (usesWorkspaceProtocol && !hasYarnLock) {
    return [
      ["pnpm", ["install", "--silent", "--no-frozen-lockfile"]],
      ["pnpm", ["install", "--silent", "--no-frozen-lockfile", "--ignore-scripts"]],
    ];
  }
  if (hasYarnLock) {
    return [
      ["yarn", ["install", "--silent"]],
      ["yarn", ["install", "--silent", "--ignore-engines", "--ignore-scripts"]],
    ];
  }
  if (hasPnpmLock) {
    return [
      ["pnpm", ["install", "--silent"]],
      ["pnpm", ["install", "--silent", "--no-frozen-lockfile", "--ignore-scripts"]],
    ];
  }
  return [
    hasLock ? ["npm", ["ci", "--no-audit", "--no-fund"]] : ["npm", ["install", "--no-audit", "--no-fund"]],
    ["npm", ["install", "--no-audit", "--no-fund", "--legacy-peer-deps", "--ignore-scripts"]],
  ];
}

// What a package.json says about monorepo workspaces:
//   isWorkspaceRoot       - pnpm-workspace.yaml, or a "workspaces" field (npm/yarn)
//   usesWorkspaceProtocol - any dependency is "workspace:..." (needs pnpm/yarn)
export function workspaceInfo(dir) {
  let pkg = {};
  try {
    pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  } catch {
    // unreadable / invalid package.json: treat as a plain project
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
  return {
    isWorkspaceRoot: existsSync(path.join(dir, "pnpm-workspace.yaml")) || Boolean(pkg.workspaces),
    usesWorkspaceProtocol: Object.values(deps).some((v) => typeof v === "string" && v.startsWith("workspace:")),
  };
}

// Install npm/yarn/pnpm deps so `snyk test` can resolve a dependency tree.
// A monorepo is installed once from its workspace root (which installs every
// member); members under a root that installed cleanly are not installed again
// on their own, where their sibling/workspace dependencies would not resolve.
export function installNpmDeps(repoDir, log, deadline) {
  const dirs = findNpmManifestDirs(repoDir);
  const warnings = [];
  const installedRoots = [];
  let skipped = 0;
  for (const dir of dirs) {
    if (deadline?.expired()) {
      skipped++;
      continue;
    }
    if (installedRoots.some((root) => dir !== root && dir.startsWith(root + path.sep))) continue;
    const ws = workspaceInfo(dir);
    const attempts = npmInstallAttempts({
      hasLock: existsSync(path.join(dir, "package-lock.json")),
      hasYarnLock: existsSync(path.join(dir, "yarn.lock")),
      hasPnpmLock: existsSync(path.join(dir, "pnpm-lock.yaml")),
      usesWorkspaceProtocol: ws.usesWorkspaceProtocol,
    });
    const rel = path.relative(repoDir, dir) || ".";
    let lastMsg = "";
    let ok = false;
    for (const [i, [cmd, args]] of attempts.entries()) {
      log(`[deps] ${cmd} ${args.join(" ")} in ${rel}${i ? " (fallback)" : ""}`);
      const res = spawnBudgeted(deadline, cmd, args, { cwd: dir, encoding: "utf8", timeout: 180_000 });
      if (res.status === 0) {
        ok = true;
        break;
      }
      lastMsg = (res.stderr || res.error?.message || "install failed").trim().split("\n").slice(-3).join(" ");
    }
    if (ok && ws.isWorkspaceRoot) installedRoots.push(dir);
    if (!ok) warnings.push(`npm[${rel}]: ${lastMsg}`);
  }
  if (skipped) warnings.push(`npm: install time budget exhausted; ${skipped} project(s) not installed (scanned from their manifests/lockfiles only)`);
  return warnings;
}

// Plain requirement specifiers from a requirements.txt (skips comments, blank
// lines and pip options such as -r / -e / --index-url).
export function readRequirementLines(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .map((l) => l.replace(/\s+#.*$/, "").trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("-"));
}

// pip's stderr ends with "[notice]" upgrade chatter; report the ERROR lines instead.
export function pipErrorSummary(stderr) {
  const lines = (stderr ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const errors = lines.filter((l) => /^ERROR:/i.test(l));
  const pick = errors.length ? errors : lines.filter((l) => !l.startsWith("[notice]"));
  return pick.slice(-2).join(" ") || "pip install failed";
}

// True when `uv sync` failed only because a package has no wheel/sdist for the
// current (sandbox) platform — an environment limitation, not a repo problem.
export function isUvPlatformWheelError(stderr) {
  return /doesn't have a source distribution or wheel for the current platform/i.test(stderr ?? "");
}

// ---- Python environment helpers -------------------------------------------

// Debian bookworm's system python.
export const SYSTEM_PYTHON = "3.11";
const PYTHON_CANDIDATES = ["3.9", "3.10", "3.11", "3.12", "3.13"];

const verParts = (v) => v.split(".").map(Number);
function cmpVer(a, b) {
  const [x, y] = [verParts(a), verParts(b)];
  return (x[0] - y[0]) || ((x[1] ?? 0) - (y[1] ?? 0));
}

// ">=3.7,<3.11" / "~=3.10" / "^3.9" -> [{op, ver}]
export function parseRequiresPython(spec) {
  const out = [];
  for (const part of String(spec ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^(>=|<=|==|!=|~=|>|<|\^)?\s*(\d+)\.(\d+)(?:\.[\w*]+)?/.exec(part);
    if (m) out.push({ op: m[1] ?? "==", ver: `${m[2]}.${m[3]}` });
  }
  return out;
}

function satisfies(candidate, constraints) {
  return constraints.every(({ op, ver }) => {
    const c = cmpVer(candidate, ver);
    switch (op) {
      case ">=": return c >= 0;
      case ">": return c > 0;
      case "<=": return c <= 0;
      case "<": return c < 0;
      case "!=": return c !== 0;
      case "~=": case "^": return c >= 0 && cmpVer(candidate, `${verParts(ver)[0]}.99`) <= 0;
      default: return c === 0;
    }
  });
}

// Which interpreter a project needs: null = the system python is fine, else a
// "3.x" for `uv venv --python`. `pinned` ("3.10" / "3.10.4") wins over a range.
export function pickPythonVersion({ requiresPython, pinned } = {}) {
  if (pinned) {
    const m = /(\d+)\.(\d+)/.exec(pinned);
    if (m) {
      const v = `${m[1]}.${m[2]}`;
      return v === SYSTEM_PYTHON ? null : v;
    }
  }
  const constraints = parseRequiresPython(requiresPython);
  if (!constraints.length) return null;
  if (satisfies(SYSTEM_PYTHON, constraints)) return null;
  return PYTHON_CANDIDATES.find((c) => satisfies(c, constraints)) ?? null;
}

// Reads .python-version, runtime.txt (python-3.10.4) and pyproject requires-python.
export function detectPythonRequirement(dir) {
  const read = (f) => {
    try { return readFileSync(path.join(dir, f), "utf8"); } catch { return ""; }
  };
  const pinned = /(\d+\.\d+(?:\.\d+)?)/.exec(read(".python-version"))?.[1] ?? /python-(\d+\.\d+(?:\.\d+)?)/.exec(read("runtime.txt"))?.[1];
  const requiresPython = /requires-python\s*=\s*["']([^"']+)["']/.exec(read("pyproject.toml"))?.[1];
  return { pinned, requiresPython };
}

// Where the virtualenv for one requirements.txt directory lives. It is created
// OUTSIDE the repo checkout (in the shared /work volume) so `snyk code test`
// never walks thousands of third-party files and reports them as first-party
// findings.
export function venvPathFor(repoDir, dir, workDir = process.env.WORK_DIR ?? "/work") {
  const rel = path.relative(repoDir, dir) || ".";
  const slug = rel === "." ? "root" : rel.replace(/[\\/]+/g, "__");
  return path.join(workDir, "venvs", slug);
}

// pip hides every release whose Requires-Python excludes the venv's interpreter, so a
// pin for a newer release surfaces as "No matching distribution found" / "from versions: none".
export function isPythonVersionError(stderr) {
  return /No matching distribution found|Could not find a version that satisfies the requirement|Requires-Python|requires a different Python/i.test(stderr ?? "");
}

// Interpreters newer than the one just tried, oldest first (3.11 -> 3.12, 3.13).
export function newerPythonVersions(tried) {
  const base = tried ?? SYSTEM_PYTHON;
  return PYTHON_CANDIDATES.filter((c) => cmpVer(c, base) > 0);
}

function pipErrorTail(res) {
  return pipErrorSummary(res.stderr || res.error?.message);
}

// Install Python deps (requirements.txt into a disposable venv, or uv/poetry projects).
// `ctx.pythonEnvs` (optional array) receives { dir, venv } for every requirements.txt
// project whose venv was created, so the scan stage can point snyk at it.
export function installPythonDeps(repoDir, log, ctx = {}) {
  const warnings = [];
  const deadline = ctx.deadline;
  let skipped = 0;
  const hasUv = spawnSync("uv", ["--version"], { encoding: "utf8" }).status === 0;
  // A venv's python is a symlink to the interpreter uv downloaded. By default that lives
  // in the install container's home, which is gone when the scan container starts, so the
  // venv's python is dangling there and `snyk test --command=<venv>/bin/python` fails.
  // Keep downloaded interpreters on the shared /work volume, next to the venvs.
  process.env.UV_PYTHON_INSTALL_DIR ||= path.join(process.env.WORK_DIR ?? "/work", "uv-python");

  for (const dir of findPipRequirementsDirs(repoDir)) {
    if (deadline?.expired()) {
      skipped++;
      continue;
    }
    const rel = path.relative(repoDir, dir) || ".";
    const venv = venvPathFor(repoDir, dir);
    const wanted = pickPythonVersion(detectPythonRequirement(dir));
    mkdirSync(path.dirname(venv), { recursive: true });
    log(`[deps] venv${wanted ? ` (python ${wanted})` : ""} + install -r requirements.txt in ${rel}`);

    // Prefer uv: it can fetch the interpreter the project asks for (the sandbox
    // only ships one system python) and installs much faster than pip.
    let made = false;
    if (hasUv) {
      const mk = spawnBudgeted(deadline, "uv", ["venv", "--seed", ...(wanted ? ["--python", wanted] : []), venv], { cwd: dir, encoding: "utf8", timeout: 180_000 });
      made = mk.status === 0;
      if (!made && wanted) warnings.push(`pip[${rel}]: could not provision python ${wanted}; fell back to system python ${SYSTEM_PYTHON}`);
    }
    if (!made) {
      const mk = spawnBudgeted(deadline, "python3", ["-m", "venv", venv], { cwd: dir, encoding: "utf8", timeout: 60_000 });
      if (mk.status !== 0) {
        warnings.push(`pip[${rel}]: venv creation failed`);
        continue;
      }
    }
    ctx.pythonEnvs?.push({ dir: rel, venv });

    const pip = path.join(venv, "bin", "pip");
    const pipArgs = ["install", "--disable-pip-version-check", "--no-input"];
    let res = spawnBudgeted(deadline, pip, [...pipArgs, "-r", "requirements.txt"], { cwd: dir, encoding: "utf8", timeout: 180_000 });
    let usedPython = wanted;
    // A pin that only exists for a newer Python (numpy 2.5.x needs 3.12+) fails on the
    // sandbox's 3.11. Rebuild the venv on 3.12, then 3.13, until the whole file installs.
    if (res.status !== 0 && hasUv && isPythonVersionError(res.stderr)) {
      for (const version of newerPythonVersions(wanted)) {
        log(`[deps] ${rel}: install failed on python ${usedPython ?? SYSTEM_PYTHON}; retrying on python ${version}`);
        const mk = spawnBudgeted(deadline, "uv", ["venv", "--seed", "--clear", "--python", version, venv], { cwd: dir, encoding: "utf8", timeout: 180_000 });
        if (mk.status !== 0) continue;
        usedPython = version;
        res = spawnBudgeted(deadline, pip, [...pipArgs, "-r", "requirements.txt"], { cwd: dir, encoding: "utf8", timeout: 180_000 });
        if (res.status === 0) break;
      }
    }
    if (res.status !== 0) {
      // pip installs atomically: one package with no wheel for this sandbox
      // leaves *everything* uninstalled. Retry requirement-by-requirement
      // so the rest still get installed for Snyk to resolve.
      const failed = [];
      for (const req of readRequirementLines(path.join(dir, "requirements.txt"))) {
        if (deadline?.expired()) break;
        const one = spawnBudgeted(deadline, pip, [...pipArgs, req], { cwd: dir, encoding: "utf8", timeout: 180_000 });
        if (one.status !== 0) failed.push(req);
      }
      const detail = pipErrorTail(res);
      warnings.push(
        failed.length
          ? `pip[${rel}]: could not install ${failed.join(", ")} (${detail}); the rest were installed individually${usedPython !== wanted ? ` (on python ${usedPython})` : ""}`
          : `pip[${rel}]: ${detail}`,
      );
    }
  }

  for (const dir of findUvProjectDirs(repoDir)) {
    if (deadline?.expired()) {
      skipped++;
      continue;
    }
    log(`[deps] uv sync in ${path.relative(repoDir, dir) || "."}`);
    let res = spawnBudgeted(deadline, "uv", ["sync"], { cwd: dir, encoding: "utf8", timeout: 180_000 });
    if (res.status !== 0) {
      // Lockfile drifted from pyproject.toml — regenerate it, then retry once.
      log(`[deps] uv sync failed, retrying after 'uv lock' in ${path.relative(repoDir, dir) || "."}`);
      spawnBudgeted(deadline, "uv", ["lock"], { cwd: dir, encoding: "utf8", timeout: 180_000 });
      res = spawnBudgeted(deadline, "uv", ["sync"], { cwd: dir, encoding: "utf8", timeout: 180_000 });
    }
    if (res.status !== 0) {
      const rel = path.relative(repoDir, dir) || ".";
      if (isUvPlatformWheelError(res.stderr) && existsSync(path.join(dir, "uv.lock"))) {
        // The sandbox is Linux/musl; some packages only ship manylinux/macOS/Windows
        // wheels, so they can't be *installed* here. Snyk SCA reads uv.lock, which
        // resolves for all platforms, so the scan is unaffected — not a real warning.
        log(`[deps] uv sync skipped in ${rel}: a dependency has no wheel for this sandbox platform; scanning uv.lock instead`);
      } else {
        const msg = (res.stderr || res.error?.message || "uv sync failed").trim().split("\n").slice(-3).join(" ");
        warnings.push(`uv[${rel}]: ${msg}`);
      }
    }
  }

  for (const dir of findPoetryProjectDirs(repoDir)) {
    if (deadline?.expired()) {
      skipped++;
      continue;
    }
    log(`[deps] poetry install in ${path.relative(repoDir, dir) || "."}`);
    const res = spawnBudgeted(deadline, "poetry", ["install", "--no-interaction"], { cwd: dir, encoding: "utf8", timeout: 180_000 });
    if (res.error?.code === "ENOENT" && existsSync(path.join(dir, "poetry.lock"))) {
      // No poetry binary: not a repo problem. Snyk SCA reads poetry.lock directly.
      log(`[deps] poetry not available; scanning poetry.lock instead in ${path.relative(repoDir, dir) || "."}`);
    } else if (res.status !== 0) {
      const msg = (res.stderr || res.error?.message || "poetry install failed").trim().split("\n").slice(-3).join(" ");
      warnings.push(`poetry[${path.relative(repoDir, dir) || "."}]: ${msg}`);
    }
  }

  if (skipped) warnings.push(`python: install time budget exhausted; ${skipped} project(s) not installed (scanned from their manifests/lockfiles only)`);
  return warnings;
}

// Interprets a finished command's stdout/stderr the same way for both the
// sync and async runners.
export function parseJsonResult(stdoutRaw, stderrRaw, status) {
  const stdout = (stdoutRaw ?? "").trim();
  const stderr = (stderrRaw ?? "").trim();
  if (!stdout) {
    return { error: stderr || `no output (exit ${status})`, raw: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { error: stderr || "failed to parse JSON output", raw: null };
  }
  // Both `snyk test` and `snyk code test` can return a valid-JSON error envelope
  // (e.g. {"ok":false,"error":"Snyk was unable to find supported files."}) instead
  // of throwing — that must NOT be read as "0 findings".
  if (parsed && !Array.isArray(parsed) && parsed.ok === false && !("vulnerabilities" in parsed)) {
    return { error: parsed.error ?? "scan reported ok:false", raw: null };
  }
  return { raw: parsed, error: null };
}

export function runJson(cmd, args, cwd) {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 1024 * 1024 * 64 });
  return parseJsonResult(res.stdout, res.stderr, res.status);
}

// Same as runJson but non-blocking, so SCA and SAST can run at the same time.
export function runJsonAsync(cmd, args, cwd, { timeoutMs } = {}) {
  const what = `${cmd} ${args[0] ?? ""}`.trim();
  return new Promise((resolve) => {
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      resolve({ error: `${what}: scan time budget exhausted before it started (timed out)`, raw: null, timedOut: true });
      return;
    }
    // detached = own process group, so a timeout can kill snyk's children too.
    const child = spawn(cmd, args, { cwd, detached: true });
    let stdout = "";
    let stderr = "";
    let done = false;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    if (timeoutMs) {
      timer = setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try { child.kill("SIGKILL"); } catch { /* already gone */ }
        }
        // Resolve now rather than waiting for pipes a grandchild may still hold open.
        finish({ error: `${what} timed out after ${Math.round(timeoutMs / 1000)}s`, raw: null, timedOut: true });
      }, timeoutMs);
    }
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => finish({ error: err.message, raw: null }));
    child.on("close", (status) => finish(parseJsonResult(stdout, stderr, status)));
    child.stdin.end();
  });
}

// A "successful" snyk result that tested nothing: every project reports
// dependencyCount 0 and no vulnerabilities (an empty or wrong environment).
// Results that don't report dependencyCount are never treated as empty.
export function isEmptyScaResult(raw) {
  if (!raw) return false;
  const projects = (Array.isArray(raw) ? raw : [raw]).filter((p) => p && typeof p === "object");
  if (!projects.length) return false;
  return projects.every(
    (p) => p.dependencyCount === 0 && !(Array.isArray(p.vulnerabilities) && p.vulnerabilities.length)
  );
}

// Keeps the diagnostic part of `snyk -d` output: drops lines that could carry
// credentials, keeps lines that mention failures/python/pip, caps the size.
export function summarizeSnykDebug(text, token = "", max = 3500) {
  const lines = String(text ?? "").split(/\r?\n/).filter((l) => {
    if (!l.trim()) return false;
    if (token && l.includes(token)) return false;
    if (/authorization|api[-_ ]?token|bearer|SNYK_TOKEN/i.test(l)) return false;
    return /error|fail|python|pip|requirements|not found|missing|exception|traceback|venv|command/i.test(l);
  });
  const out = lines.join(" | ");
  return out.length > max ? out.slice(-max) : out;
}

// Number of requirement lines in a requirements.txt (comments, blanks and
// option lines such as -r / --index-url are not requirements).
export function countRequirements(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("-")).length;
}

// Whole snyk error, on one line, for logs (the first line alone often hides the cause).
export function oneLineError(err, max = 1500) {
  return String(err ?? "").replace(/\s*\n\s*/g, " | ").slice(0, max);
}

// One-line summary of a raw snyk result, for logs.
export function describeScaResult(raw) {
  if (!raw) return "no output";
  const projects = (Array.isArray(raw) ? raw : [raw]).filter((p) => p && typeof p === "object");
  const deps = projects.reduce((n, p) => n + (Number(p.dependencyCount) || 0), 0);
  const vulns = projects.reduce((n, p) => n + (Array.isArray(p.vulnerabilities) ? p.vulnerabilities.length : 0), 0);
  return `projects=${projects.length} dependencies=${deps} vulnerabilities=${vulns}`;
}

export function tallySca(raw) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  const issues = [];
  if (!raw) return { counts, issues, projects: 0 };
  const projects = Array.isArray(raw) ? raw : [raw];
  let projectCount = 0;
  for (const proj of projects) {
    if (!proj || typeof proj !== "object") continue;
    projectCount += 1;
    const vulns = Array.isArray(proj.vulnerabilities) ? proj.vulnerabilities : [];
    const seen = new Set();
    for (const v of vulns) {
      const key = v.id ?? `${v.title}:${v.packageName}:${v.version}`;
      if (seen.has(key)) continue; // dedupe repeated dependency paths to the same vuln
      seen.add(key);
      const sev = (v.severity ?? "low").toLowerCase();
      if (counts[sev] !== undefined) counts[sev] += 1;
      issues.push({
        severity: sev,
        title: v.title,
        package: v.packageName,
        version: v.version,
        id: v.id,
        target: proj.displayTargetFile,
      });
    }
  }
  return { counts, issues, projects: projectCount };
}

// SARIF `level` -> Snyk Code severity (the CLI doesn't emit a security-severity
// score, so this mirrors Snyk's own note/warning/error -> low/medium/high mapping).
export const LEVEL_TO_SEVERITY = { note: "low", warning: "medium", error: "high" };

export function tallySast(raw) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  const issues = [];
  if (!raw || !Array.isArray(raw.runs)) return { counts, issues };
  for (const run of raw.runs) {
    const rules = run?.tool?.driver?.rules ?? [];
    const ruleById = Object.fromEntries(rules.map((r) => [r.id, r]));
    for (const res of run.results ?? []) {
      const rule = ruleById[res.ruleId] ?? {};
      const sev = LEVEL_TO_SEVERITY[res.level] ?? "low";
      counts[sev] += 1;
      const loc = res.locations?.[0]?.physicalLocation;
      issues.push({
        severity: sev,
        ruleId: res.ruleId,
        title: rule.shortDescription?.text ?? res.ruleId,
        file: loc?.artifactLocation?.uri,
        line: loc?.region?.startLine,
      });
    }
  }
  return { counts, issues };
}

// Weighted deduction: start at 10, subtract per finding, floor at 0.
export const WEIGHTS = { critical: 3, high: 1, medium: 0.3, low: 0.1 };

// Fast-fail: a repo with more than 10 findings above "low" severity is
// unambiguously bad — skip the weighted math and drop it straight to 0.
export const NON_LOW_CUTOFF = 10;

export function computeScore(scaCounts, sastCounts) {
  const nonLowCount = ["critical", "high", "medium"].reduce(
    (sum, sev) => sum + (scaCounts[sev] ?? 0) + (sastCounts[sev] ?? 0),
    0
  );
  if (nonLowCount > NON_LOW_CUTOFF) return 0;

  let deduction = 0;
  for (const sev of Object.keys(WEIGHTS)) {
    deduction += WEIGHTS[sev] * ((scaCounts[sev] ?? 0) + (sastCounts[sev] ?? 0));
  }
  const score = Math.max(0, 10 - deduction);
  return Math.round(score * 10) / 10;
}


// ---- Scan-stage helpers -----------------------------------------------------

// Errors worth retrying: the scan service/network hiccuped, nothing about the repo.
const TRANSIENT_RE = /TLS handshake timeout|unexpected EOF|\bEOF\b|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|timed? ?out|rate.?limit|\b429\b|\b50[0234]\b|bad gateway|service unavailable|temporarily unavailable|context deadline|connection reset|net\/http/i;
export function isTransientError(msg) {
  return TRANSIENT_RE.test(msg ?? "");
}

// Failures caused by the sandbox's own setup (so a fixed tool should retry them),
// not by anything in the scanned repo. Not worth retrying within a run.
const ENV_FAILURE_RE = /could not find 'python'|spawn python ENOENT|missing node_modules|something went wrong getting dependencies/i;
export function isEnvFailure(msg) {
  return ENV_FAILURE_RE.test(msg ?? "");
}

// "Nothing to scan" is a result (0 findings), not a failure.
const NOT_APPLICABLE_RE = /no dependency manifests|could not detect supported target files|unable to find supported files|no supported (?:files|target files)/i;
export function isNotApplicableError(msg) {
  return NOT_APPLICABLE_RE.test(msg ?? "");
}

// Retries `fn` (resolving to { raw, error }) while it fails with a transient error.
export async function withRetry(fn, { attempts = 3, baseMs = 3000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), jitter = Math.random } = {}) {
  let last;
  for (let i = 1; i <= attempts; i++) {
    last = await fn(i);
    // A timeout used up its time budget; retrying would only spend more of it.
    if (!last.error || last.timedOut || !isTransientError(last.error)) return { ...last, attempts: i };
    if (i < attempts) await sleep(baseMs * 2 ** (i - 1) * (0.75 + jitter() * 0.5));
  }
  return { ...last, attempts };
}

// The `snyk test` invocations for one repo: one per pip project (run with that
// project's venv python, which is where its packages were installed), plus one
// --all-projects run for everything else. --skip-unresolved keeps one broken
// project from failing the whole scan.
export function buildScaPlan(pythonEnvs = []) {
  const common = ["--skip-unresolved", "--json"];
  const envs = pythonEnvs.filter((e) => e?.venv);
  const exclude = envs.length ? "--exclude=.snyk-venv,requirements.txt" : "--exclude=.snyk-venv";
  const runs = [{ label: "all-projects", cwd: ".", args: ["test", "--all-projects", exclude, ...common] }];
  for (const e of envs) {
    runs.push({
      label: `pip:${e.dir}`,
      cwd: e.dir,
      args: ["test", "--file=requirements.txt", "--package-manager=pip", `--command=${path.join(e.venv, "bin", "python")}`, ...common],
      // Used only when the venv-based run fails (e.g. the venv is incomplete
      // because a pinned package could not be installed): the same file tested
      // without the venv, so requirements.txt is not dropped from the result.
      fallback: {
        label: `pip-novenv:${e.dir}`,
        cwd: e.dir,
        args: ["test", "--file=requirements.txt", "--package-manager=pip", ...common],
      },
    });
  }
  return runs;
}

// Combines several `snyk test` results into one { raw, error, notApplicable }.
// Successful runs win; "nothing to scan" is not an error; only when every run
// really failed is the combined result an error.
export function mergeScaResults(results) {
  const ok = results.filter((r) => r.raw);
  if (ok.length) {
    const raw = ok.flatMap((r) => (Array.isArray(r.raw) ? r.raw : [r.raw]));
    const partial = results.filter((r) => r.error && !isNotApplicableError(r.error)).map((r) => r.error);
    return { raw, error: null, notApplicable: false, partialErrors: partial };
  }
  const errors = results.map((r) => r.error).filter(Boolean);
  if (errors.length && errors.every(isNotApplicableError)) return { raw: null, error: null, notApplicable: true, partialErrors: [] };
  const real = errors.filter((e) => !isNotApplicableError(e));
  return { raw: null, error: [...new Set(real)].slice(0, 2).join(" | ") || "no scan output", notApplicable: false, partialErrors: [] };
}

// A score is only meaningful when both scans actually covered the repo. A scan
// that failed contributes "no findings", which would otherwise read as 10/10.
export function scoreOrNull(coverage, scaCounts, sastCounts) {
  return coverage.sca && coverage.sast ? computeScore(scaCounts, sastCounts) : null;
}
