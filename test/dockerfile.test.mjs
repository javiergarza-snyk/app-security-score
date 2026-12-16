import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");

// Regression: musl (Alpine) can't install manylinux-only wheels such as lancedb.
test("Dockerfile: sandbox base image is glibc, not musl/Alpine", () => {
  const from = dockerfile.split("\n").find((l) => /^FROM\s/i.test(l));
  assert.ok(from, "FROM line present");
  assert.doesNotMatch(from, /alpine/i);
});
