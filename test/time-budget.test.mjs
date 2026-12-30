import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDeadline, spawnBudgeted, runJsonAsync, withRetry, installNpmDeps, installPythonDeps } from "../docker/lib.mjs";
import { run } from "../cli.mjs";

const SLEEP = ["-e", "setTimeout(() => {}, 60000)"];

test("createDeadline: remaining/expired/cap follow the clock", () => {
  let t = 1000;
  const d = createDeadline(500, () => t);
  assert.equal(d.remaining(), 500);
  assert.equal(d.expired(), false);
  assert.equal(d.cap(180_000), 500); // a step never gets more than what is left
  assert.equal(d.cap(100), 100);
  t = 1400;
  assert.equal(d.remaining(), 100);
  t = 1500;
  assert.equal(d.expired(), true);
  assert.equal(d.remaining(), 0);
  assert.ok(d.cap(180_000) >= 1); // never 0: spawnSync treats 0 as "no timeout"
});

test("spawnBudgeted: an expired deadline skips the command entirely", () => {
  const d = createDeadline(0);
  const res = spawnBudgeted(d, "node", ["-e", "process.exit(0)"], { encoding: "utf8" });
  assert.equal(res.skipped, true);
  assert.notEqual(res.status, 0);
  assert.match(res.error.message, /budget exhausted/);
});

test("spawnBudgeted: a step is killed when the budget runs out, not after its own long timeout", () => {
  const d = createDeadline(300);
  const t0 = Date.now();
  const res = spawnBudgeted(d, "node", SLEEP, { encoding: "utf8", timeout: 180_000 });
  assert.ok(Date.now() - t0 < 5_000, "should stop near the 300ms budget");
  assert.notEqual(res.status, 0);
});

test("runJsonAsync: a run past timeoutMs is killed and flagged timedOut", async () => {
  const t0 = Date.now();
  const res = await runJsonAsync("node", SLEEP, process.cwd(), { timeoutMs: 300 });
  assert.ok(Date.now() - t0 < 5_000);
  assert.equal(res.timedOut, true);
  assert.equal(res.raw, null);
  assert.match(res.error, /timed out after/);
});

test("runJsonAsync: no time left means it never starts", async () => {
  const res = await runJsonAsync("node", ["-e", "console.log('{}')"], process.cwd(), { timeoutMs: 0 });
  assert.equal(res.timedOut, true);
});

test("runJsonAsync: without timeoutMs it behaves as before", async () => {
  const res = await runJsonAsync("node", ["-e", `console.log(JSON.stringify({ok:true,vulnerabilities:[]}))`], process.cwd());
  assert.equal(res.error, null);
});

// Regression: the timeout message contains "timed out", which the transient-error
// pattern retries. A timeout used up the budget, so retrying must not happen.
test("withRetry: a timed-out run is not retried", async () => {
  let calls = 0;
  const res = await withRetry(async () => {
    calls++;
    return { raw: null, error: "snyk code timed out after 360s", timedOut: true };
  }, { sleep: async () => {} });
  assert.equal(calls, 1);
  assert.equal(res.attempts, 1);
  assert.equal(res.timedOut, true);
});

test("withRetry: an ordinary transient error is still retried", async () => {
  let calls = 0;
  await withRetry(async () => {
    calls++;
    return { raw: null, error: "TLS handshake timeout" };
  }, { sleep: async () => {}, attempts: 3 });
  assert.equal(calls, 3);
});

test("installNpmDeps: with the budget spent, installs are skipped with one warning", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "budget-npm-"));
  try {
    for (const sub of ["a", "b", "c"]) {
      const p = path.join(dir, sub);
      mkdirSync(p);
      writeFileSync(path.join(p, "package.json"), JSON.stringify({ name: sub, version: "1.0.0" }));
    }
    const warnings = installNpmDeps(dir, () => {}, createDeadline(0));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /time budget exhausted; 3 project\(s\) not installed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installPythonDeps: with the budget spent, requirements projects are skipped with one warning", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "budget-py-"));
  try {
    writeFileSync(path.join(dir, "requirements.txt"), "requests\n");
    const ctx = { pythonEnvs: [], deadline: createDeadline(0) };
    const warnings = installPythonDeps(dir, () => {}, ctx);
    assert.deepEqual(ctx.pythonEnvs, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /time budget exhausted; 1 project\(s\) not installed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression: a `docker run` client ignores SIGTERM-by-proxy when PID 1 has no
// handler, so a timeout must kill the container (onTimeout) and not wait forever.
test("cli run(): on timeout it calls onTimeout, kills the client and resolves", async () => {
  let called = false;
  const t0 = Date.now();
  const res = await run("node", SLEEP, { timeoutMs: 300, onTimeout: async () => { called = true; } });
  assert.equal(called, true);
  assert.ok(res.error);
  assert.match(res.error.message, /timed out/);
  assert.ok(Date.now() - t0 < 8_000);
});
