import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cacheKey, loadCache, saveCache, isCacheable, isSetupFailure, remember, makeEntry, lookup, cachedNote } from "../cache.mjs";
import { precheckRepo } from "../cli.mjs";

const SHA = "a".repeat(40);
const good = { repoUrl: "https://github.com/a/b", score: 9, coverage: { sca: true, sast: true }, sca: {}, sast: {} };
const opts = { version: "1.10.0", now: Date.parse("2026-12-16T00:00:00Z") };

test("cacheKey: case, .git and trailing slash don't create duplicate entries", () => {
  assert.equal(cacheKey("https://github.com/A/B.git"), cacheKey("https://github.com/a/b/"));
});

test("isCacheable: every outcome is remembered, failures included, except setup problems", () => {
  assert.equal(isCacheable(good), true);
  assert.equal(isCacheable({ ...good, score: null, error: "Clone failed: fatal: remote end hung up unexpectedly" }), true);
  assert.equal(isCacheable({ ...good, score: null, error: "Clone failed: fatal: early EOF" }), false, "a dropped connection is transient");
  assert.equal(isCacheable({ ...good, score: null, error: "stage2 produced no output (command timed out after 480000ms)" }), false);
  assert.equal(isCacheable({ ...good, sca: { error: "Could not detect supported target files in /work/repo." } }), true);
  assert.equal(isCacheable({ ...good, sca: { error: "Failed to get dependencies for all 1 potential projects." } }), true);
  // transient / sandbox-environment failures are NOT replayed from the cache (v1.14)
  assert.equal(isCacheable({ ...good, sca: { error: "connect ETIMEDOUT 1.2.3.4:443" } }), false);
  assert.equal(isCacheable({ ...good, sast: { error: "net/http: TLS handshake timeout" } }), false);
  assert.equal(isCacheable({ ...good, sast: { error: "unexpected EOF" } }), false);
  assert.equal(isCacheable({ ...good, sca: { error: "Failed to get dependencies for all 1 potential projects. Something went wrong getting dependencies" } }), false);
  // a bad token or an internal exception would poison every repo in the list
  assert.equal(isCacheable({ ...good, sast: { error: "Use `snyk auth` to authenticate." } }), false);
  assert.equal(isCacheable({ repoUrl: "x", score: null, error: "unexpected error: docker died" }), false);
  assert.equal(isSetupFailure("401 Unauthorized"), true);
  assert.equal(isCacheable(null), false);
});

test("lookup: hit while the commit is unchanged, however old; miss when the repo changed", () => {
  const cache = { [cacheKey("https://github.com/a/b")]: makeEntry(good, SHA, "1.10.0", opts.now - 400 * 86_400_000) };
  assert.ok(lookup(cache, "https://github.com/a/b", SHA, opts), "old entries still hit");
  assert.ok(lookup(cache, "https://github.com/a/b", SHA, { ...opts, version: "9.9.9" }), "tool version doesn't matter");
  assert.equal(lookup(cache, "https://github.com/a/b", "b".repeat(40), opts), null, "repo changed");
  assert.equal(lookup(cache, "https://github.com/a/b", SHA, { ...opts, maxAgeDays: 30 }), null, "optional age limit");
  assert.equal(lookup(cache, "https://github.com/a/b", undefined, opts), null, "unknown sha never hits");
  assert.equal(lookup(cache, "https://github.com/other/repo", SHA, opts), null);
});

test("cachedNote: says when, which commit, and how to bypass", () => {
  assert.match(cachedNote(makeEntry(good, SHA, "1", Date.parse("2026-12-10T12:00:00Z"))), /cached result from 2026-12-10 \(commit aaaaaaa unchanged; --force/);
});

test("saveCache/loadCache: round-trips, leaves no temp file, tolerates corrupt or missing files", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cache-"));
  const file = path.join(dir, "scan-cache.json");
  assert.deepEqual(loadCache(file), {});
  const cache = { k: makeEntry(good, SHA, "1.10.0") };
  saveCache(file, cache);
  assert.deepEqual(loadCache(file), cache);
  assert.deepEqual(readdirSync(dir), ["scan-cache.json"]);
  writeFileSync(file, "{not json");
  assert.deepEqual(loadCache(file), {});
  writeFileSync(file, "[1,2]");
  assert.deepEqual(loadCache(file), {});
});

test("precheckRepo: still fails open (no sha) when the host is unreachable", async () => {
  const r = await precheckRepo("https://127.0.0.1:1/owner/repo", 10_000);
  assert.equal(r.exists, true);
  assert.equal(r.sha, undefined);
});

// Regression: entries were stored under the raw URL but looked up lowercased, so any
// repo with an uppercase letter (e.g. CherishtheK/DemoDirector) never hit the cache.
test("remember/lookup: mixed-case URLs, .git and trailing slash all hit the same entry", () => {
  const cache = {};
  remember(cache, "https://github.com/CherishtheK/DemoDirector", makeEntry(good, SHA, "1"));
  for (const u of ["https://github.com/CherishtheK/DemoDirector", "https://github.com/cherishthek/demodirector", "https://github.com/CherishtheK/DemoDirector.git/"]) {
    assert.ok(lookup(cache, u, SHA), u);
  }
});

test("loadCache: re-keys entries saved under a mixed-case URL by an older version (newest wins)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cache-"));
  const file = path.join(dir, "scan-cache.json");
  const older = makeEntry(good, SHA, "1", Date.parse("2026-01-01"));
  const newer = makeEntry(good, "c".repeat(40), "1", Date.parse("2026-02-01"));
  writeFileSync(file, JSON.stringify({ "https://github.com/CherishtheK/DemoDirector": older, "https://github.com/cherishthek/demodirector": newer }));
  const cache = loadCache(file);
  assert.deepEqual(Object.keys(cache), ["https://github.com/cherishthek/demodirector"]);
  assert.equal(cache["https://github.com/cherishthek/demodirector"].sha, "c".repeat(40));
  assert.ok(lookup(cache, "https://github.com/CherishtheK/DemoDirector", "c".repeat(40)));
});
