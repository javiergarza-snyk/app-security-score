import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseTargets, parseTargetsFile, toCsv, resultToCsvRow, resultNotes, csvCell, summarizeCloneError, CSV_HEADER,
} from "../report.mjs";
import { extractFileFlag } from "../cli.mjs";

const ok = {
  repoUrl: "https://github.com/a/b",
  score: 9.8,
  coverage: { sca: true, sast: true },
  installWarnings: [],
  sca: { counts: { critical: 1, high: 2, medium: 3, low: 4 } },
  sast: { counts: { critical: 0, high: 0, medium: 0, low: 2 } },
};

test("parseTargets: skips blanks/comments, trims, dedupes, handles CRLF", () => {
  const text = "# hackathon\r\nhttps://github.com/a/b\r\n\r\n  https://github.com/c/d  \nhttps://github.com/a/b\n";
  assert.deepEqual(parseTargets(text), ["https://github.com/a/b", "https://github.com/c/d"]);
});

test("parseTargetsFile: reads a file from disk and errors when missing", () => {
  const f = path.join(mkdtempSync(path.join(os.tmpdir(), "targets-")), "repos.txt");
  writeFileSync(f, "https://github.com/a/b\n");
  assert.deepEqual(parseTargetsFile(f), ["https://github.com/a/b"]);
  assert.throws(() => parseTargetsFile(f + ".missing"));
  assert.throws(() => parseTargetsFile(path.dirname(f)), /not a regular file/);
});

test("extractFileFlag: supports --file x, --file=x, repeats, and keeps other args", () => {
  assert.deepEqual(extractFileFlag(["--file", "a.txt", "u1"]), { rest: ["u1"], files: ["a.txt"] });
  assert.deepEqual(extractFileFlag(["--file=a.txt", "--file", "b.txt"]), { rest: [], files: ["a.txt", "b.txt"] });
  assert.throws(() => extractFileFlag(["--file"]), /requires a path/);
  assert.throws(() => extractFileFlag(["--file", "--rebuild"]), /requires a path/);
});

test("CSV header matches the requested columns", () => {
  assert.deepEqual(CSV_HEADER, ["Repo URL", "First Party Code results", "dependencies results", "score", "notes"]);
});

test("resultToCsvRow: successful result folds critical into H", () => {
  assert.deepEqual(resultToCsvRow(ok), ["https://github.com/a/b", "H:0 M:0 L:2", "H:3 M:3 L:4", 9.8, ""]);
});

test("resultToCsvRow: error result leaves counts/score blank and puts the error in notes", () => {
  const row = resultToCsvRow({ repoUrl: "https://github.com/x/y", error: "Cannot access repository (not found or private)", score: null });
  assert.deepEqual(row, ["https://github.com/x/y", "", "", "", "Cannot access repository (not found or private)"]);
});

test("resultNotes: scan failures and install warnings are all reported", () => {
  const notes = resultNotes({
    ...ok,
    coverage: { sca: false, sast: true },
    sca: { counts: {}, error: "boom" },
    installWarnings: ["pip[.]: x"],
  });
  assert.deepEqual(notes, ["Dependency scan did not run (boom)", "install warning: pip[.]: x"]);
});

test("csvCell: quotes commas, quotes and newlines", () => {
  assert.equal(csvCell("plain"), "plain");
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
  assert.equal(csvCell("a\nb"), '"a\nb"');
});

test("toCsv: header + one line per result; notes with commas stay in one cell", () => {
  const csv = toCsv([ok, { ...ok, repoUrl: "https://github.com/c/d", installWarnings: ["a, b"] }]);
  const lines = csv.trim().split("\n");
  assert.equal(lines[0], CSV_HEADER.join(","));
  assert.equal(lines[1], "https://github.com/a/b,H:0 M:0 L:2,H:3 M:3 L:4,9.8,");
  assert.equal(lines[2], 'https://github.com/c/d,H:0 M:0 L:2,H:3 M:3 L:4,9.8,"install warning: a, b"');
});

// Security: repo-controlled text must not become a live spreadsheet formula.
test("resultToCsvRow: notes starting with a formula character are defused", () => {
  const row = resultToCsvRow({ ...ok, installWarnings: [] , error: '=HYPERLINK("http://evil")' });
  assert.equal(row[4][0], "'");
});

test("summarizeCloneError: not-found/private repos get a clear message", () => {
  const stderr = "Cloning into '/work/repo'...\nfatal: repository 'https://github.com/x/y/' not found\n";
  assert.match(summarizeCloneError(stderr), /^Cannot access repository \(not found or private\): fatal: repository/);
  assert.match(summarizeCloneError("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), /^Cannot access/);
  assert.match(summarizeCloneError("fatal: unable to access: Could not resolve host"), /^Clone failed: /);
  assert.equal(summarizeCloneError(""), "Clone failed: clone failed");
});
