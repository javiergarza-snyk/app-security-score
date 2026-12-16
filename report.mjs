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
  const notes = [];
  if (!result.coverage?.sca) notes.push(`Dependency scan did not run (${result.sca?.error})`);
  if (!result.coverage?.sast) notes.push(`Code scan did not run (${result.sast?.error})`);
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

// Boil git's clone stderr down to the useful line, e.g.
// "fatal: repository 'https://github.com/x/y/' not found".
export function summarizeCloneError(stderr) {
  const lines = (stderr ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const fatal = lines.filter((l) => /^(fatal|error):/i.test(l));
  const msg = (fatal.length ? fatal : lines).slice(-1)[0] ?? "clone failed";
  if (/not found|could not read Username|Authentication failed|terminal prompts disabled/i.test(msg)) {
    return `Cannot access repository (not found or private): ${msg}`;
  }
  return `Clone failed: ${msg}`;
}
