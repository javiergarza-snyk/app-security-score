# Changelog

All notable changes to this project are documented in this file.
Versioning follows `major.minor` (semver-style, patch omitted for this project's size).

## [1.18.0] - Unreleased

One slow repo no longer holds up a `--file` list. Found when a run appeared to stop at
`srujana-vandanapu/ReferralHub`: that repo was a cache hit; the next one in the file
(`joshkumar50/hindsight-incident-agent`, ~100 MB of Python) was still installing/scanning,
and its result, and every later repo's printed line, were held back behind it.

### Fixed
- **Results are printed as each repo finishes**, not in file order. Lines carry `[n/total]`
  so they stay identifiable; the CSV is still in input order. Before, one slow repo
  hid every line after it until it was done.
- **A timed-out container was never actually stopped.** The host sent SIGTERM to the
  `docker run` client, which forwards it to the container's PID 1; that has no handler
  and ignores it, so the run could outlive its timeout indefinitely. The containers are
  now named and removed with `docker rm -f` on timeout, and the client is SIGKILLed.
- **Install time was the sum of many per-step 180 s timeouts** (every npm project, each
  pip retry, then one 180 s attempt *per requirement*). Stage 1 now has a single wall-clock
  budget (150 s, `SCORE_INSTALL_BUDGET_SEC`); when it runs out the remaining installs are
  skipped with one warning and the scan still runs on the manifests/lockfiles, instead of
  the repo being killed with no result. `git clone` is capped at 120 s.
- **`snyk test` / `snyk code test` had no timeout of their own**, so a hung run ended with
  the 8 min container kill and lost the finished scan's result too. Stage 2 has a 360 s
  budget (`SCORE_SCAN_BUDGET_SEC`); a run that exceeds it is killed (with its child
  processes), reported as timed out, and the other scan's result is kept (score withheld,
  with a note). Timeouts are never retried (they matched the "transient" pattern and
  would have been retried up to 3 times), and the `snyk -d` diagnostic re-run is skipped.
  Timeouts are not cached, so the repo is retried on the next run.
### Added
- Each result records `timings: { installMs, scanMs }` (in `reports/<repo>.json`), and the
  per-repo log shows `[time] stage 1/2 took Ns`, so slow repos are easy to find and the
  budgets easy to tune.
- `SCORE_INSTALL_BUDGET_SEC` and `SCORE_SCAN_BUDGET_SEC` environment overrides.
- Needs `node cli.mjs --rebuild ...` once: the budgets live in the sandbox image's scripts.

## [1.17.0] - Unreleased

### Fixed
- **A venv-based pip scan that tested nothing counted as clean.** CausalCrew and
  Data_and_ai went from SCA H2/M3 and H38/M19 to 0/0/0 in 1.16.0 with no warning. A
  result in which every project reports `dependencyCount: 0` and no vulnerabilities is now
  treated like a failed run and falls back to testing `requirements.txt` without the venv.
  The fallback result is kept unless it is empty too.
- **An empty pip result is a failed scan, not a clean one.** In CausalCrew the venv run
  failed ("Failed to test pip project") and the no-venv fallback returned `projects=1
  dependencies=0`, which was reported as SCA 0/0/0. When a repo's `requirements.txt` lists
  packages and nothing was tested, the SCA scan now counts as failed (score withheld, with a
  note saying 0 of N requirements were tested).
- **Venv python was a dangling symlink in the scan container.** When the install stage
  fetched Python 3.12/3.13 with uv (CausalCrew, Data_and_ai), the interpreter was stored in
  the install container's home and vanished before the scan stage, so
  `snyk test --command=<venv>/bin/python` exited with status 2 ("Failed to test pip
  project"). uv's interpreters now go to `/work/uv-python` on the shared volume.
  (Inferred from the `snyk -d` output, which shows the legacy pip workflow exiting 2; the
  next run confirms it.)
### Added
- When the venv-based pip test fails, it is re-run once with `snyk -d` and the diagnostic
  lines are logged as `[snyk-debug]` (lines that look like credentials are dropped, and so
  is any line containing the token). Needed because the JSON error is just "Failed to test pip project".
- The full snyk error text is logged (it used to be cut to the first line, which hides the
  cause of "Failed to test pip project").
- Each SCA run logs `projects / dependencies / vulnerabilities`, so an empty result is
  visible in the container output.

## [1.16.0] - Unreleased

### Fixed
- **Regression from 1.15.0: pip projects lost their SCA results.** The `--all-projects`
  run excludes `requirements.txt` when a venv run covers it, so when that venv run failed
  (CausalCrew, Data_and_ai, aws-agentic-ai-hackathon: "Failed to test pip project") the
  repo ended with no SCA data at all. A failed venv run now falls back to testing the
  same `requirements.txt` without the venv (`--skip-unresolved`), which restores the
  pre-1.15.0 coverage. The first run's error is still logged.

## [1.15.0] - Unreleased

Three more install-warning causes fixed (found by analysing the warnings left after 1.14.0).

### Fixed
- **Pinned packages that need a newer Python.** When `pip install -r requirements.txt`
  fails with "No matching distribution found" / "from versions: none" (e.g.
  `numpy==2.5.3` needs Python 3.12+, but the sandbox venv is 3.11), the venv is rebuilt
  with `uv venv --clear --python 3.12`, then 3.13, and the whole file is retried. Other
  pip errors (e.g. `ResolutionImpossible`) are not retried. If nothing works, the
  warning says which Python it ended on.
- **`workspace:` dependencies failed under npm** (`EUNSUPPORTEDPROTOCOL`). A project
  that declares `workspace:` dependencies is now installed with pnpm, and a monorepo
  (pnpm-workspace.yaml or a `workspaces` field) is installed once from its root; members
  under a root that installed cleanly are not installed again on their own, where
  their sibling dependencies couldn't resolve (`npm error enoent`). If the root install
  fails, members are still tried individually.
- **`poetry` was missing from the image** (`spawnSync poetry ENOENT`). The Dockerfile now
  installs it (`uv tool install poetry`). Should it still be unavailable, a project
  with a `poetry.lock` is no longer reported as an install warning, since Snyk reads
  the lockfile.

## [1.14.0] - Unreleased

Fewer failed scans, and no more misleading scores. Based on an analysis of a
123-repo run in which ~half the dependency scans and ~35 SAST results were
failing or wrong.

### Fixed
- **No `python` in the sandbox.** Snyk's pip and poetry scans call `python`, and the
  image only had `python3` ("Could not find 'python' on your PATH", "Something went
  wrong getting dependencies"). The image now installs `python-is-python3`.
- **SAST results polluted by the sandbox's own virtualenv.** The pip venv used to live
  at `<repo>/.snyk-venv`, so `snyk code test` reported hundreds of "first-party"
  findings from third-party packages (the recurring ~396 H / ~144 M / ~242 L
  pattern). Venvs now live outside the checkout (`/work/venvs/<project>`);
  `.snyk-venv` is also excluded from the SCA walk and the local-copy tar.
- **`snyk test` couldn't see the installed packages.** Each `requirements.txt` project
  is now scanned with `--file=requirements.txt --command=<its venv>/bin/python`;
  everything else uses `--all-projects --skip-unresolved`, so one unresolvable
  project no longer fails the whole SCA scan. Results are merged; skipped projects
  are listed in the notes.
- **Wrong Python version.** Venvs are created with `uv venv --seed --python <ver>`
  using `.python-version`, `runtime.txt` or `requires-python` when the system
  Python (3.11) doesn't fit; falls back to the system Python with a warning.
- **A failed scan no longer scores 0 or 10.** When SCA or SAST did not complete the
  score is withheld (`n/a` on screen, blank in the CSV); `provisionalScore` in the
  JSON report keeps the would-be number for reference.
- **"Nothing to scan" is not a failure.** No dependency manifests / no supported
  source files now count as 0 findings with a "not applicable" note.

### Changed
- Transient Snyk errors (TLS handshake timeout, unexpected EOF, 429/5xx) are
  retried up to 3 times with exponential backoff and jitter
  (`SNYK_RETRY_BASE_MS`, default 3000, is for tests). Credentialed scans are capped at
  4 at a time regardless of clone/install concurrency (`SCORE_SCAN_CONCURRENCY`).
- The scan cache no longer remembers transient failures (timeouts, EOF, 429/5xx) or
  sandbox-environment failures (missing python, missing node_modules, "Something
  went wrong getting dependencies"). Failed, incomplete or venv-polluted entries
  written by an older tool version are rescanned automatically; good results are
  still reused. (Run once with `--force` to rescan everything.)
- npm/yarn/pnpm installs fall back to a relaxed install (`--legacy-peer-deps`,
  `--ignore-engines`, `--no-frozen-lockfile`, `--ignore-scripts`) when the strict
  install fails, so Snyk has a `node_modules` to read.
- Clone / availability failures say what went wrong: not found or private (GitHub
  returns the same answer for deleted, renamed and private repos), network/DNS,
  TLS/certificate, or rate-limit/server error.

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
