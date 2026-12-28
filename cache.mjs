// Remembers which repos were already scanned, so an unchanged repo isn't
// scanned again, whether that scan succeeded or failed. An entry is keyed by
// clone URL and valid for as long as the repo is still at the same commit (HEAD
// sha from `git ls-remote`).

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isTransientError, isEnvFailure } from "./docker/lib.mjs";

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

// What is NOT remembered: failures that are about *our* setup or a passing
// network/service hiccup rather than the repo, which would otherwise be replayed
// from the cache until the repo changes (a bad/expired SNYK_TOKEN, an internal
// exception, a TLS handshake timeout, a sandbox that couldn't resolve
// dependencies). Genuine repo outcomes -- scan results, unanalysable repos,
// missing repos -- are remembered for that commit.
export function isSetupFailure(message) {
  return /snyk auth|authenticat|unauthori[sz]ed|\b40[13]\b|^unexpected error:/i.test(message ?? "");
}

export function isCacheable(result) {
  if (!result) return false;
  const errors = [result.error, result.sca?.error, result.sast?.error, ...(result.sca?.partialErrors ?? [])];
  return !errors.some((e) => e && (isSetupFailure(e) || isTransientError(e) || isEnvFailure(e)));
}

// Did this result have a problem a newer version of the tool might fix?
// (a failure, an incomplete scan, or SAST "findings" in the sandbox's own venv).
export function hasRetryableProblem(result) {
  if (!result) return true;
  if (result.error) return true;
  if (result.coverage && (!result.coverage.sca || !result.coverage.sast)) return true;
  return (result.sast?.issues ?? []).some((i) => /(^|\/)\.snyk-venv\//.test(i?.file ?? ""));
}

export function makeEntry(result, sha, version, now = Date.now()) {
  return { sha, version, scannedAt: new Date(now).toISOString(), result };
}

// Returns the cached entry if the repo is still at the commit that was scanned.
// Entries never expire on their own (use --force to rescan); set maxAgeDays only
// if you want a time limit as well.
export function lookup(cache, cloneUrl, sha, { now = Date.now(), maxAgeDays, version } = {}) {
  if (!sha) return null;
  const entry = cache[cacheKey(cloneUrl)];
  if (!entry || entry.sha !== sha) return null;
  // A failed/incomplete scan from an older tool version is retried by a newer one
  // (the failure may have been a bug that has since been fixed). Good results stay.
  if (version && entry.version && entry.version !== version && hasRetryableProblem(entry.result)) return null;
  if (maxAgeDays) {
    const age = now - Date.parse(entry.scannedAt);
    if (!(age >= 0) || age > maxAgeDays * 86_400_000) return null;
  }
  return entry;
}

export function cachedNote(entry) {
  return `cached result from ${entry.scannedAt.slice(0, 10)} (commit ${entry.sha.slice(0, 7)} unchanged; --force to rescan)`;
}
