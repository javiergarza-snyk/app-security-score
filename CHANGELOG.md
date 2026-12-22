# Changelog

All notable changes to this project are documented in this file.
Versioning follows `major.minor` (semver-style, patch omitted for this project's size).

## [1.13.0] - Unreleased

### Added
- Live progress table for `--file` on an interactive terminal: every repo is
  listed up front as `queued`, shown as an animated `running...` while it is
  scanned, and the row is replaced in place by its result. Piped/redirected
  output (and lists taller than the terminal) keep the plain one-line-per-repo
  format in input order.

## [1.12.0] - Unreleased

### Changed
- `--file` output lines (and `[n/N]` numbering) now follow the order of the input
  file, not scan-finish order; a finished repo waits for the ones before it. CSVs
  were already in input order.

### Added
- `--brief`: with `--file`, each line shows only `[n/N] owner/repo score`
  (`ERROR` for failures). Also writes `reports/scores-<timestamp>-brief.csv`
  (`repo,score`) next to the full CSV, which is still written.

### Changed
- `--file` runs open with `Scanning N repos. This may take a few minutes.` and
  then print only one `[n/N] owner/repo ... score` line per repo. The 30s
  `[running] …` heartbeat and the `[batch]` line are gone. Long error messages
  are truncated on screen (100 chars); the CSV keeps the full text.

## [1.10.0] - Unreleased

### Added
- Scan cache (`reports/scan-cache.json`): a repo already scanned is not scanned
  again until it changes. Entries are keyed by clone URL and the repo's HEAD
  commit (from the availability pre-check's `git ls-remote`), so a cache hit
  needs no clone and no Docker. Failures are cached too (scan errors,
  unanalysable repos, clone failures, timeouts) and not retried while the commit
  is unchanged; the row says `cached result from <date> (commit <sha>
  unchanged; --force to rescan)`. Not cached: failures caused by our setup
  rather than the repo (bad/expired Snyk token, internal exceptions), which would
  otherwise poison the whole list. Entries don't expire (optional
  `SCORE_CACHE_MAX_AGE_DAYS`) and aren't invalidated by tool upgrades; `--force`
  rescans everything. Repo URLs are matched case-insensitively (and ignoring
  `.git` / trailing `/`); older entries saved under a mixed-case URL are picked
  up automatically. Batch runs print a `[running] …` line every 30s listing the
  repos still being scanned, so a long scan doesn't look stuck, and end with a `Done: N repos — X scanned, Y from
  cache, Z errors` summary.

## [1.9.0] - Unreleased

### Changed
- `--file` batch mode is now quiet: one line per repo (`[n/N] owner/repo`,
  SAST counts, SCA counts, score, and any notes/errors summarized to one
  line). Full detail stays in the CSV and `reports/*.json`.
- Repos are checked for availability before any Docker work: an unauthenticated
  `git ls-remote` on the host (all targets at once, no clone, no repo code
  run). Missing/private repos fail in ~1s, and if every target is bad no image
  is built and no container starts. Only a definite "not found / needs auth"
  stops a target; TLS/DNS/timeouts fall through to the sandbox.
- GitHub web URLs (`.../tree/<branch>`, `.git`, trailing slash) are reduced to
  `https://github.com/<owner>/<repo>`; the default branch is scanned and a note
  says what was ignored.
- Batch concurrency now defaults to one slot per CPU and per GiB of Docker
  memory, capped at 8 (single/few-target runs stay at 4).
  `SCORE_CONCURRENCY` still overrides.
- `snyk test` (SCA) and `snyk code test` (SAST) now run at the same time inside
  the scan container instead of one after the other.

## [1.8.0] - Unreleased

### Added
- `--file <file>` scans every repo listed in a text file (one URL or local path
  per line; blank lines and `#` comments ignored; duplicates dropped) and
  writes `reports/scores-<timestamp>.csv` with the columns `Repo URL`,
  `First Party Code results`, `dependencies results`, `score`, `notes`. The
  CSV is rewritten after each repo finishes (rows in input order), so partial
  results survive an interruption. Can be combined with positional targets.
  Spreadsheet-formula characters at the start of a cell are defused.

### Fixed
- A repo that can't be cloned (not found / private) now reports git's actual
  reason instead of a generic "stage1 never produced /work/repo" error, and
  skips the pointless stage 2. Stage 2 timeouts also report the timeout.
- An unexpected exception while scoring one repo no longer aborts the whole
  batch; it becomes that repo's error row.

## [1.7.0] - Unreleased

### Changed
- Sandbox image base switched from `node:22-alpine` (musl) to
  `node:22-bookworm-slim` (glibc). Packages that only publish manylinux wheels
  (e.g. `lancedb`) could not be installed in the old image, so their projects
  were left partly unresolved before Snyk ran. Rebuild with `--rebuild`.

## [1.6.0] - Unreleased

### Fixed
- `uv sync` failing in the Linux/musl sandbox because a dependency (e.g.
  `lancedb`) has no wheel for that platform is no longer reported as an
  "install warning". Snyk SCA reads `uv.lock`, which is platform-independent,
  so the scan is unaffected; the skip is now just logged.
- `pip install -r requirements.txt` failing on one package with no wheel for
  the sandbox platform used to leave every dependency uninstalled. It now
  retries requirement-by-requirement, and the install warning names the
  packages that failed and shows pip's `ERROR:` line instead of the trailing
  `[notice] new pip release` text.

## [1.5.0] - Unreleased

### Changed
- Multiple repo/local-path targets passed in one `cli.mjs` invocation now scan
  concurrently (default 4 at a time, override with `SCORE_CONCURRENCY`)
  instead of one at a time. Each target's `docker` calls were switched from
  `spawnSync` to an async `spawn`-based helper, since a blocking `spawnSync`
  call would otherwise serialize "concurrent" targets the instant any one of
  them shells out. Each target's progress/diagnostic lines are now buffered
  and flushed as one block right when that target finishes (rather than
  streamed live), so concurrent targets' output doesn't interleave.

## [1.4.0] - Unreleased

### Added
- Local-clone scanning: `node cli.mjs <local-path>` now scores a repo you've
  already cloned to disk, in addition to a GitHub URL. The local directory is
  streamed into the same ephemeral, per-run Docker volume as a tar archive
  piped through `docker cp -` (never a bind mount), excluding vendored/build
  directories (`node_modules`, `.venv`, `.git`, etc.) so a pre-existing local
  install isn't dragged in, and then `chown -R root:root` inside the volume
  (via a normal, non-hardened container) so the copy's ownership matches what
  a fresh `git clone` would produce. That last step matters: the install/scan
  containers run with `--cap-drop ALL`, so without it, container-root can't
  write into a directory that still carries the host user's original uid/gid
  — install/build scripts still only ever run inside the sandbox, and the
  two-stage credential isolation is unchanged.

## [1.3.0] - Unreleased

### Changed
- Sandbox `Dockerfile` base image switched from `node:20-bookworm-slim` to
  `node:22-alpine`. The Debian bookworm base carried 127 unique OS-level
  vulnerabilities (4 critical, 14 high — none with an available fix in
  Debian 12's perl/util-linux/zlib packages, so no Debian tag bump could
  reach zero); `node:22-alpine` has 10, all low severity, none critical/high.
  `apt-get` packages were swapped for their `apk` equivalents (`build-base`,
  `python3-dev`, `linux-headers` added for native npm/Python extension
  builds); the apk repository URLs were switched to `http://` (package
  integrity is enforced by apk's own signing, not transport TLS — matching
  the pattern the Debian base already used) since some `https://` egress
  paths get intercepted by TLS-inspecting corporate proxies before the
  `docker/certs/` CA trust step runs; and the `docker/certs/` corporate-CA
  `COPY` destination was flattened (Alpine's `update-ca-certificates`,
  unlike Debian's, doesn't scan subdirectories). Verified npm native addons
  (node-gyp), pip C-extension builds, and `uv sync` all still work under
  musl libc.

## [1.2.0] - Unreleased

### Added
- `AGENTS.md` — instructions for coding agents (Claude Code, Codex, Cursor,
  etc.) working in this repo: how to run the tool, requirements, the
  branch/changelog/version/test/scan workflow, and the credential-isolation
  design so agents don't accidentally weaken it. `CLAUDE.md` points here.
- README: documented scanning multiple repos in one `cli.mjs` call, and an
  example of keeping `SNYK_TOKEN` in a local file (e.g. `~/.secrets/snyk.env`)
  and `source`-ing it instead of typing the token inline.

## [1.1.0] - 2026-08-18

### Added
- `CHANGELOG.md` (this file) to track changes going forward.
- Functional + regression test suite (`test/`) using Node's built-in test
  runner (`node --test`), covering the scoring formula, SCA/SAST tallying,
  manifest detection, and the `ok:false` coverage-gap fix.
- `npm test` script in `package.json`.

## [1.0.0] - 2026-08-17

### Added
- Initial release: Docker-sandboxed CLI (`cli.mjs`) that scores a public
  GitHub repo 0-10 using Snyk SCA (`snyk test`) + SAST (`snyk code test`).
- Two-stage container isolation: an uncredentialed `install` stage
  (clone + npm/yarn/pnpm/pip/uv install) and a credentialed `scan` stage
  (only this stage receives `SNYK_TOKEN`), sharing one ephemeral Docker
  volume that's destroyed after each run. No host paths are bind-mounted.
- Weighted scoring: `10 − (critical×3 + high×1 + medium×0.3 + low×0.1)`,
  floored at 0; a repo with more than 10 combined non-low findings scores
  0 outright.
- Coverage-gap detection: a scan stage that returns `{"ok": false, ...}`
  (e.g. "no supported files") is reported as a skipped scan with a reason,
  never silently counted as "0 findings, full score."
- Auto dependency installation for npm/yarn/pnpm and Python
  (`requirements.txt` via a disposable venv, or `uv`/`poetry` projects)
  before the SCA scan runs, so dependency trees actually resolve.
- Corporate TLS proxy support (`docker/certs/`) — drop a root CA `.crt` in
  to let the Docker build succeed behind interception proxies (e.g.
  Zscaler); gitignored, never published.
- `README.md` covering requirements (Docker, Node >= 20), free Snyk signup,
  Personal Access Token creation, and usage.
