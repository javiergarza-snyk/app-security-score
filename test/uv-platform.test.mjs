import test from "node:test";
import assert from "node:assert/strict";
import { isUvPlatformWheelError, pipErrorSummary, readRequirementLines } from "../docker/lib.mjs";

test("isUvPlatformWheelError: matches uv's missing-platform-wheel error (regression: lancedb on musl)", () => {
  const stderr =
    "error: Distribution `lancedb==0.39.0 @ registry+https://pypi.org/simple` can't be installed because it doesn't have a source distribution or wheel for the current platform";
  assert.equal(isUvPlatformWheelError(stderr), true);
});

test("isUvPlatformWheelError: other uv failures are still real warnings", () => {
  assert.equal(isUvPlatformWheelError("error: No solution found when resolving dependencies"), false);
  assert.equal(isUvPlatformWheelError(undefined), false);
});

test("pipErrorSummary: drops [notice] upgrade chatter, keeps the ERROR line (regression: lancedb via cognee)", () => {
  const stderr = [
    "ERROR: No matching distribution found for lancedb<0.40.0,>=0.39.0 (from cognee)",
    "[notice] A new release of pip is available: 26.3 -> 26.3.1",
    "[notice] To update, run: /work/repo/.snyk-venv/bin/python3 -m pip install --upgrade pip",
  ].join("\n");
  assert.equal(pipErrorSummary(stderr), "ERROR: No matching distribution found for lancedb<0.40.0,>=0.39.0 (from cognee)");
  assert.equal(pipErrorSummary(""), "pip install failed");
});

test("readRequirementLines: skips comments, blanks and pip options", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const f = join(mkdtempSync(join(tmpdir(), "req-")), "requirements.txt");
  writeFileSync(f, "# c\n\nflask==2.0  # web\n-r other.txt\n--index-url x\ncognee>=1\n");
  assert.deepEqual(readRequirementLines(f), ["flask==2.0", "cognee>=1"]);
  assert.deepEqual(readRequirementLines("/nonexistent/requirements.txt"), []);
});
