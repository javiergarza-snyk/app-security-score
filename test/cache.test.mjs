import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cacheKey, loadCache, saveCache, isCacheable, makeEntry, lookup, cachedNote } from "../cache.mjs";
import { precheckRepo } from "../cli.mjs";

const SHA = "a".repeat(40);
const good = { repoUrl: "https://github.com/a/b", score: 9, coverage: { sca: true, sast: true }, sca: {}, sast: {} };
const opts = { version: "1.10.0", now: Date.parse("2026-12-16T00:00:00Z") };

test("cacheKey: case, .git and trailing slash don't create duplicate entries", () => {
  assert.equal(cacheKey("https://github.com/A/B.git"), cacheKey("https://github.com/a/b/"));
});

test("isCacheable: stable outcomes are cached (even when a scanner can't analyse the repo); transient failures are not", () => {
  assert.equal(isCacheable(good), true);
  assert.equal(isCacheable({ ...good, error: "x" }), false);
  assert.equal(isCacheable({ ...good, score: null }), false);
  // deterministic for the same commit -> cache it
  const noManifest = { ...good, coverage: { sca: false, sast: true }, sca: { error: "Could not detect supported target files in /work/repo." } };
  assert.equal(isCacheable(noManifest), true);
  const depsFail = { ...good, coverage: { sca: false, sast: true }, sca: { error: "Failed to get dependencies for all 1 potential projects." } };
  assert.equal(isCacheable(depsFail), true);
  // transient -> retry next time
  assert.equal(isCacheable({ ...good, coverage: { sca: true, sast: false }, sast: { error: "Use `snyk auth` to authenticate." } }), false);
  assert.equal(isCacheable({ ...good, sca: { error: "connect ETIMEDOUT 1.2.3.4:443" } }), false);
  assert.equal(isCacheable({ ...good, sast: { error: "no output (exit null)" } }), false);
  assert.equal(isCacheable({ ...good, sca: { error: "429 Too Many Requests" } }), false);
});

test("lookup: hit only for same commit, same tool version, and fresh enough", () => {
  const cache = { [cacheKey("https://github.com/a/b")]: makeEntry(good, SHA, "1.10.0", opts.now - 86_400_000) };
  assert.ok(lookup(cache, "https://github.com/a/b", SHA, opts));
  assert.equal(lookup(cache, "https://github.com/a/b", "b".repeat(40), opts), null, "repo changed");
  assert.equal(lookup(cache, "https://github.com/a/b", SHA, { ...opts, version: "1.11.0" }), null, "tool changed");
  assert.equal(lookup(cache, "https://github.com/a/b", SHA, { ...opts, now: opts.now + 10 * 86_400_000 }), null, "expired");
  assert.ok(lookup(cache, "https://github.com/a/b", SHA, { ...opts, now: opts.now + 10 * 86_400_000, maxAgeDays: 30 }));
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
