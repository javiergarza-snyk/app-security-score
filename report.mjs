// Pure helpers for batch mode (--file): parsing the repo list, turning a scan
// result into printable notes, and writing the CSV. No Docker or I/O here
// except parseTargetsFile's file read, so everything is unit-testable.

import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const MAX_TARGETS_FILE_BYTES = 1024 * 1024;

export const CSV_HEADER = ["Repo URL", "First Party Code results", "dependencies results", "score", "notes"];

// One target (repo URL or local path) per line. Blank lines and lines starting
// with "#" are ignored; duplicates are dropped, keeping first-seen order.
export function parseTargets(text) {
  const seen = new Set();
  const targets = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || seen.has(line)) continue;
    seen.add(line);
    targets.push(line);
  }
  return targets;
}

export function parseTargetsFile(file) {
  const resolved = path.resolve(file);
  const info = statSync(resolved);
  if (!info.isFile()) throw new Error("not a regular file");
  if (info.size > MAX_TARGETS_FILE_BYTES) throw new Error("file is too large to be a repo list (over 1 MiB)");
  return parseTargets(readFileSync(resolved, "utf8"));
}

// Critical is folded into "High", matching the on-screen summary.
export function displayCounts(counts = {}) {
  return { H: (counts.critical ?? 0) + (counts.high ?? 0), M: counts.medium ?? 0, L: counts.low ?? 0 };
}

export function formatCounts(counts) {
  const c = displayCounts(counts);
  return `H:${c.H} M:${c.M} L:${c.L}`;
}

// Everything worth telling the user about a result: a hard error, scans that
// didn't run, and install warnings.
export function resultNotes(result) {
  if (result.error) return [result.error];
  const notes = [...(result.notes ?? [])];
  if (result.notApplicable?.sca) notes.push("No dependency manifests found: SCA not applicable (counted as 0 findings)");
  if (result.notApplicable?.sast) notes.push("No supported source files found: SAST not applicable (counted as 0 findings)");
  if (!result.coverage?.sca) notes.push(`Dependency scan did not run (${result.sca?.error})`);
  if (!result.coverage?.sast) notes.push(`Code scan did not run (${result.sast?.error})`);
  for (const e of result.sca?.partialErrors ?? []) notes.push(`some dependency projects were skipped (${e})`);
  if (result.score == null && (!result.coverage?.sca || !result.coverage?.sast)) notes.push("score withheld: a scan did not complete");
  for (const w of result.installWarnings ?? []) notes.push(`install warning: ${w}`);
  return notes;
}

// Spreadsheet apps execute cells that start with = + - @ (and tab/CR); notes can
// contain text from the scanned repo, so defuse those with a leading apostrophe.
function neutralizeFormula(value) {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

export function csvCell(value) {
  const s = String(value ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function resultToCsvRow(result) {
  const failed = Boolean(result.error);
  return [
    neutralizeFormula(result.repoUrl ?? ""),
    failed ? "" : formatCounts(result.sast?.counts),
    failed ? "" : formatCounts(result.sca?.counts),
    failed || result.score == null ? "" : result.score,
    neutralizeFormula(resultNotes(result).join(" | ").replace(/\s*\r?\n\s*/g, " ")),
  ];
}

export function toCsv(results) {
  return [CSV_HEADER, ...results.map(resultToCsvRow)].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

// --brief CSV: repo and score only; failed repos get ERROR, like the screen.
export function toBriefCsv(results) {
  const rows = results.map((r) => [neutralizeFormula(r.repoUrl ?? ""), r.error ? "ERROR" : (r.score ?? "")]);
  return [["repo", "score"], ...rows].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

// Boil git's clone stderr down to the useful line, e.g.
// "fatal: repository 'https://github.com/x/y/' not found".
export function summarizeCloneError(stderr) {
  const lines = (stderr ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const fatal = lines.filter((l) => /^(fatal|error):/i.test(l));
  const msg = (fatal.length ? fatal : lines).slice(-1)[0] ?? "clone failed";
  const { kind } = classifyGitError(msg);
  if (kind === "inaccessible") return `Cannot access repository (not found or private): ${msg}`;
  if (kind === "network") return `Clone failed (network/DNS problem, try again): ${msg}`;
  if (kind === "tls") return `Clone failed (TLS/certificate problem; see docker/certs/README.md): ${msg}`;
  if (kind === "server") return `Clone failed (GitHub rate limit or server error, try again later): ${msg}`;
  return `Clone failed: ${msg}`;
}

// GitHub "web" URLs (…/tree/<branch>, …/blob/…, …/issues, trailing slash, .git)
// aren't cloneable as written. Reduce them to https://github.com/<owner>/<repo>.
// Returns null for anything that isn't a github.com https URL, else
// { cloneUrl, note } where note is set only if something was dropped.
export function normalizeGithubUrl(target) {
  const m = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(\/.*)?$/i.exec(target.trim());
  if (!m) return null;
  const [, owner, repo, extra] = m;
  const cloneUrl = `https://github.com/${owner}/${repo}`;
  const dropped = (extra ?? "").replace(/\/+$/, "");
  return { cloneUrl, note: dropped ? `URL path "${dropped}" ignored; scanned the default branch` : undefined };
}

// Short display name for the one-line summary: github URLs become owner/repo.
export function shortName(target) {
  const n = normalizeGithubUrl(target);
  return n ? n.cloneUrl.replace("https://github.com/", "") : target;
}

// Collapse a list of notes into one line of at most `max` characters.
export function oneLineNotes(notes, max = 110) {
  const line = notes.join("; ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

// The result half of a --file line (everything after the repo name).
export function resultStatus(result, { brief = false } = {}) {
  if (brief) return result.error ? "ERROR" : String(result.score);
  if (result.error) return `ERROR: ${oneLineNotes([result.error], 100)}`;
  const notes = oneLineNotes(resultNotes(result));
  const score = result.score == null ? "n/a" : `${result.score}/10`;
  return `SAST ${formatCounts(result.sast?.counts)} | SCA ${formatCounts(result.sca?.counts)} | score ${score}${notes ? ` | ${notes}` : ""}`;
}

// The quiet (--file) per-repo line: [n/N], name, then the result.
export function summaryLine(result, { index, total, brief = false } = {}) {
  const prefix = index != null ? `[${String(index).padStart(String(total).length)}/${total}] ` : "";
  const name = shortName(result.repoUrl ?? "").padEnd(40);
  return `${prefix}${name} ${resultStatus(result, { brief })}`;
}

// Decides how many targets to scan at once. Honors SCORE_CONCURRENCY; otherwise
// 4 for small runs, and for batches roughly one slot per CPU and per GiB of the
// Docker VM's memory (each slot runs install + scan containers), capped at 8.
export function pickConcurrency({ envValue, batch, cpus, memBytes }) {
  const forced = Number(envValue);
  if (forced >= 1) return Math.floor(forced);
  if (!batch) return 4;
  const byMem = memBytes ? Math.floor(memBytes / 2 ** 30) : 4;
  return Math.max(2, Math.min(8, cpus || 4, byMem));
}

// A target has definitively no public repo only when git says so; any other
// failure (TLS, DNS, timeout) must NOT be treated as "not found".
export function isRepoMissingError(stderr) {
  return /repository .* not found|could not read Username|terminal prompts disabled|Authentication failed|returned error: 40[134]/i.test(
    stderr ?? ""
  );
}

// Buckets a git error so a "cannot access" row says what actually went wrong.
// GitHub answers identically for a deleted, renamed and a private repository, so
// "inaccessible" cannot be narrowed further from the outside.
export function classifyGitError(stderr) {
  const t = stderr ?? "";
  if (isRepoMissingError(t) || /not found|could not read Username|Authentication failed|terminal prompts disabled/i.test(t)) {
    return { kind: "inaccessible", message: "repository not found or private (GitHub gives the same answer for deleted, renamed and private repos)" };
  }
  if (/SSL|TLS|certificate/i.test(t)) return { kind: "tls", message: "TLS/certificate error reaching GitHub" };
  if (/Could not resolve host|name resolution|Network is unreachable|Connection refused|Failed to connect|timed out|early EOF|RPC failed/i.test(t)) {
    return { kind: "network", message: "network/DNS problem reaching GitHub" };
  }
  if (/rate limit|\b429\b|returned error: 5\d\d/i.test(t)) return { kind: "server", message: "GitHub rate limit or server error" };
  return { kind: "unknown", message: "unknown git error" };
}
