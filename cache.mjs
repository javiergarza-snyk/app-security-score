// Remembers which repos were already scanned, so an unchanged repo isn't
// scanned again, whether that scan succeeded or failed. An entry is keyed by
// clone URL and valid for as long as the repo is still at the same commit (HEAD
// sha from `git ls-remote`).

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export function cacheKey(cloneUrl) {
  return cloneUrl.trim().replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
}

export function loadCache(file) {
  try {
    if (!existsSync(file)) return {};
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    // Re-key through cacheKey so entries written under a differently-cased URL
    // (older versions stored the raw URL) are still found. Newest entry wins.
    const out = {};
    for (const [k, v] of Object.entries(data)) {
      const key = cacheKey(k);
      if (!out[key] || Date.parse(v?.scannedAt) >= Date.parse(out[key].scannedAt)) out[key] = v;
    }
    return out;
  } catch {
    return {}; // corrupt cache is just a cold cache
  }
}

// Store an entry under the same key lookup() uses — always go through this.
export function remember(cache, cloneUrl, entry) {
  cache[cacheKey(cloneUrl)] = entry;
}

export function saveCache(file, cache) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cache, null, 2));
  renameSync(tmp, file); // atomic: an interrupted run can't leave a half-written cache
}

// What is NOT remembered: failures that are about *our* setup rather than the
// repo, which would otherwise poison every repo in a list (a bad/expired
// SNYK_TOKEN, or an internal/Docker-level exception). Everything else —
// including scan failures, unanalysable repos, clone failures and timeouts — is
// remembered for that commit and not retried until the repo changes.
export function isSetupFailure(message) {
  return /snyk auth|authenticat|unauthori[sz]ed|\b40[13]\b|^unexpected error:/i.test(message ?? "");
}

export function isCacheable(result) {
  if (!result) return false;
  return ![result.error, result.sca?.error, result.sast?.error].some((e) => e && isSetupFailure(e));
}

export function makeEntry(result, sha, version, now = Date.now()) {
  return { sha, version, scannedAt: new Date(now).toISOString(), result };
}

// Returns the cached entry if the repo is still at the commit that was scanned.
// Entries never expire on their own (use --force to rescan); set maxAgeDays only
// if you want a time limit as well.
export function lookup(cache, cloneUrl, sha, { now = Date.now(), maxAgeDays } = {}) {
  if (!sha) return null;
  const entry = cache[cacheKey(cloneUrl)];
  if (!entry || entry.sha !== sha) return null;
  if (maxAgeDays) {
    const age = now - Date.parse(entry.scannedAt);
    if (!(age >= 0) || age > maxAgeDays * 86_400_000) return null;
  }
  return entry;
}

export function cachedNote(entry) {
  return `cached result from ${entry.scannedAt.slice(0, 10)} (commit ${entry.sha.slice(0, 7)} unchanged; --force to rescan)`;
}
