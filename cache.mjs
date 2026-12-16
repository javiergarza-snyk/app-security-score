// Remembers which repos were already scanned, so an unchanged repo isn't
// scanned again. An entry is keyed by clone URL and valid only for the same
// commit (HEAD sha from `git ls-remote`), the same tool version (scoring or
// sandbox changes invalidate it), and while younger than the max age (new
// vulnerabilities get published without the repo changing).

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export const DEFAULT_MAX_AGE_DAYS = 7;

export function cacheKey(cloneUrl) {
  return cloneUrl.trim().replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();
}

export function loadCache(file) {
  try {
    if (!existsSync(file)) return {};
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {}; // corrupt cache is just a cold cache
  }
}

export function saveCache(file, cache) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cache, null, 2));
  renameSync(tmp, file); // atomic: an interrupted run can't leave a half-written cache
}

// Failures that say nothing about the repo and may well succeed next time.
export function isTransientScanError(message) {
  return /snyk auth|authenticat|unauthori[sz]ed|\b40[13]\b|\b429\b|rate.?limit|\b5\d\d\b|timed? ?out|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|network|socket|TLS|certificate|no output \(exit/i.test(
    message ?? ""
  );
}

// A finished scan is worth remembering even if a scanner couldn't analyse this
// repo (e.g. "no supported manifest", "failed to get dependencies"): that result
// repeats for the same commit. Hard errors and transient failures (auth, network,
// timeouts) are not remembered, so they are retried next time.
export function isCacheable(result) {
  if (!result || result.error || result.score == null) return false;
  return ![result.sca?.error, result.sast?.error].some((e) => e && isTransientScanError(e));
}

export function makeEntry(result, sha, version, now = Date.now()) {
  return { sha, version, scannedAt: new Date(now).toISOString(), result };
}

// Returns the cached entry if it is still valid for this repo state, else null.
export function lookup(cache, cloneUrl, sha, { version, now = Date.now(), maxAgeDays = DEFAULT_MAX_AGE_DAYS } = {}) {
  if (!sha) return null;
  const entry = cache[cacheKey(cloneUrl)];
  if (!entry || entry.sha !== sha || entry.version !== version) return null;
  const age = now - Date.parse(entry.scannedAt);
  if (!(age >= 0) || age > maxAgeDays * 86_400_000) return null;
  return entry;
}

export function cachedNote(entry) {
  return `cached result from ${entry.scannedAt.slice(0, 10)} (commit ${entry.sha.slice(0, 7)} unchanged; --force to rescan)`;
}
