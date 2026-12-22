// Live progress table for --file runs: every repo gets a row up front, and
// each row's status is rewritten in place ("queued" -> animated "running..."
// -> final text). Only used on an interactive terminal; piped output keeps the
// plain one-line-per-repo format so logs and CI stay readable.

const FRAMES = ["running", "running.", "running..", "running..."];

export function formatRow(label, status) {
  return `${label} ${status}`;
}

export function createLiveTable({ labels, stream = process.stdout, intervalMs = 400 }) {
  const status = labels.map(() => "queued");
  const running = new Set();
  let frame = 0;
  let drawn = false;
  let timer = null;

  const text = (i) => (running.has(i) ? FRAMES[frame % FRAMES.length].padEnd(10) : status[i]);
  const rows = () => labels.map((l, i) => formatRow(l, text(i)));

  function erase() {
    if (drawn) stream.write(`\x1b[${labels.length}A\x1b[0J`);
    drawn = false;
  }
  function draw() {
    stream.write(rows().join("\n") + "\n");
    drawn = true;
  }
  function redraw() {
    erase();
    draw();
  }

  return {
    start() {
      draw();
      timer = setInterval(() => {
        frame++;
        if (running.size) redraw();
      }, intervalMs);
      timer.unref?.();
    },
    setRunning(i) {
      running.add(i);
      status[i] = "running";
    },
    setDone(i, finalText) {
      running.delete(i);
      status[i] = finalText;
      redraw();
    },
    // Lets other code print a line (e.g. a docker build notice) without it
    // landing in the middle of the table.
    around(fn) {
      erase();
      try {
        return fn();
      } finally {
        draw();
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      redraw();
    },
  };
}
