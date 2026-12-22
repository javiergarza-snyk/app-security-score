import test from "node:test";
import assert from "node:assert/strict";
import { createLiveTable } from "../live.mjs";

function fakeStream() {
  const chunks = [];
  return { chunks, write: (s) => chunks.push(s), text: () => chunks.join("") };
}

test("live table: draws every row up front as queued", () => {
  const s = fakeStream();
  const t = createLiveTable({ labels: ["[1/2] a/b", "[2/2] c/d"], stream: s, intervalMs: 1e6 });
  t.start();
  t.stop();
  assert.match(s.chunks[0], /^\[1\/2\] a\/b queued\n\[2\/2\] c\/d queued\n$/);
});

test("live table: running rows animate, done rows show the final text, redraws erase the old rows", () => {
  const s = fakeStream();
  const t = createLiveTable({ labels: ["x", "y"], stream: s, intervalMs: 5 });
  t.start();
  t.setRunning(0);
  return new Promise((resolve) => setTimeout(() => {
    t.setDone(0, "9.5");
    t.stop();
    const out = s.text();
    assert.match(out, /x running\.\.\./); // animation reached three dots
    assert.match(out, /\x1b\[2A\x1b\[0J/); // cursor moved up over both rows before redraw
    assert.match(out, /x 9\.5\ny queued\n$/); // final frame: score replaced "running", other row untouched
    resolve();
  }, 120));
});

test("live table: around() clears the table, runs the fn, then redraws", () => {
  const s = fakeStream();
  const t = createLiveTable({ labels: ["x"], stream: s, intervalMs: 1e6 });
  t.start();
  const r = t.around(() => 42);
  t.stop();
  assert.equal(r, 42);
  assert.ok(s.chunks.some((c) => c === "\x1b[1A\x1b[0J"));
});
