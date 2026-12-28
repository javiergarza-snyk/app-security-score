import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseTargets, parseTargetsFile, toCsv, toBriefCsv, resultToCsvRow, resultNotes, csvCell, summarizeCloneError, CSV_HEADER,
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
  assert.match(summarizeCloneError("fatal: unable to access: Could not resolve host"), /^Clone failed \(network\/DNS problem/);
  assert.equal(summarizeCloneError(""), "Clone failed: clone failed");
});

import {
  normalizeGithubUrl, shortName, oneLineNotes, summaryLine, pickConcurrency, isRepoMissingError,
} from "../report.mjs";
import { precheckRepo } from "../cli.mjs";
import { parseJsonResult, runJsonAsync } from "../docker/lib.mjs";

test("normalizeGithubUrl: strips /tree/<branch>, .git, trailing slash and notes what was dropped", () => {
  assert.deepEqual(normalizeGithubUrl("https://github.com/a/b"), { cloneUrl: "https://github.com/a/b", note: undefined });
  assert.deepEqual(normalizeGithubUrl("https://github.com/a/b.git"), { cloneUrl: "https://github.com/a/b", note: undefined });
  assert.deepEqual(normalizeGithubUrl("https://github.com/a/b/"), { cloneUrl: "https://github.com/a/b", note: undefined });
  const n = normalizeGithubUrl("https://github.com/cfireborn/decision-ledger/tree/codex/native-security");
  assert.equal(n.cloneUrl, "https://github.com/cfireborn/decision-ledger");
  assert.match(n.note, /\/tree\/codex\/native-security.*default branch/);
  assert.equal(normalizeGithubUrl("https://gitlab.com/a/b"), null);
  assert.equal(normalizeGithubUrl("git@github.com:a/b.git"), null);
  assert.equal(shortName("https://github.com/a/b/tree/x"), "a/b");
  assert.equal(shortName("/some/local/path"), "/some/local/path");
});

test("summaryLine: one line with name, SAST, SCA, score; notes appended and truncated", () => {
  const line = summaryLine({ ...ok, installWarnings: ["x".repeat(300)] }, { index: 3, total: 30 });
  assert.equal(line.split("\n").length, 1);
  assert.match(line, /^\[ 3\/30\] a\/b\s+SAST H:0 M:0 L:2 \| SCA H:3 M:3 L:4 \| score 9.8\/10 \| install warning: x+…$/);
  const err = summaryLine({ repoUrl: "https://github.com/x/y", error: "Cannot access repository (not found or private)" });
  assert.match(err, /^x\/y\s+ERROR: Cannot access repository/);
  assert.equal(oneLineNotes(["a", "b\nc"]), "a; b c");
});

test("pickConcurrency: env override wins; batches scale with cpus/memory, capped at 8; non-batch stays 4", () => {
  const GiB = 2 ** 30;
  assert.equal(pickConcurrency({ envValue: "12", batch: true, cpus: 4, memBytes: 4 * GiB }), 12);
  assert.equal(pickConcurrency({ envValue: undefined, batch: false, cpus: 16, memBytes: 64 * GiB }), 4);
  assert.equal(pickConcurrency({ envValue: undefined, batch: true, cpus: 16, memBytes: 64 * GiB }), 8);
  assert.equal(pickConcurrency({ envValue: undefined, batch: true, cpus: 11, memBytes: 7.6 * GiB }), 7);
  assert.equal(pickConcurrency({ envValue: undefined, batch: true, cpus: 2, memBytes: 1 * GiB }), 2);
});

test("isRepoMissingError: only definite not-found/auth messages count; TLS/DNS do not", () => {
  assert.equal(isRepoMissingError("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), true);
  assert.equal(isRepoMissingError("remote: Repository not found.\nfatal: repository 'https://github.com/a/b/' not found"), true);
  assert.equal(isRepoMissingError("fatal: unable to access 'https://github.com/a/b/': SSL certificate problem: unable to get local issuer certificate"), false);
  assert.equal(isRepoMissingError("fatal: unable to access: Could not resolve host: github.com"), false);
  assert.equal(isRepoMissingError(undefined), false);
});

test("precheckRepo: fails open when the host is unreachable (not reported as missing)", async () => {
  const r = await precheckRepo("https://127.0.0.1:1/owner/repo", 10_000);
  assert.equal(r.exists, true);
});

test("parseJsonResult / runJsonAsync: same semantics as runJson, including the ok:false envelope", async () => {
  assert.deepEqual(parseJsonResult('{"ok":false,"error":"nope"}', "", 1), { raw: null, error: "nope" });
  assert.equal(parseJsonResult("", "", 2).error, "no output (exit 2)");
  const good = await runJsonAsync("node", ["-e", 'console.log(JSON.stringify({vulnerabilities:[1]}))'], process.cwd());
  assert.deepEqual(good, { raw: { vulnerabilities: [1] }, error: null });
  const bad = await runJsonAsync("node", ["-e", "console.log('{\"ok\":false,\"error\":\"x\"}')"], process.cwd());
  assert.equal(bad.error, "x");
  const missing = await runJsonAsync("definitely-not-a-command-xyz", [], process.cwd());
  assert.ok(missing.error);
});

test("summaryLine truncates long errors on screen; the CSV keeps the full text", () => {
  const long = "boom ".repeat(100);
  const line = summaryLine({ repoUrl: "https://github.com/x/y", error: long });
  assert.ok(line.length < 180 && line.endsWith("…"));
  assert.ok(toCsv([{ repoUrl: "https://github.com/x/y", error: long, score: null }]).includes(long.trim()));
});

test("summaryLine brief: only name and score; errors show just ERROR", () => {
  assert.match(summaryLine(ok, { index: 1, total: 6, brief: true }), /^\[1\/6\] a\/b\s+9.8$/);
  assert.match(summaryLine({ repoUrl: "https://github.com/x/y", error: "long" }, { brief: true }), /^x\/y\s+ERROR$/);
});

test("toBriefCsv: repo,score only; failures are ERROR", () => {
  const csv = toBriefCsv([ok, { repoUrl: "https://github.com/x/y", error: "boom, bad", score: null }]);
  assert.equal(csv, "repo,score\nhttps://github.com/a/b,9.8\nhttps://github.com/x/y,ERROR\n");
});
