/**
 * Keeping Magpie inside the memory it is allowed.
 *
 * These cover the two decisions behind an out-of-memory kill that took the
 * add-on down every few hours and left nothing but "Killed" in its log: how
 * much heap V8 may use on a given machine, and when that figure is worth
 * saying out loud.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { heapBudgetMb } from '../scripts/heap-budget.mjs';
import {
  considerSample,
  describeMemory,
  freshWatchState,
  isUnderPressure,
  startMemoryWatch,
} from '../packages/core/dist/memory.js';

const GB = 1024 * 1024 * 1024;

test('the heap budget leaves the rest of the machine room', () => {
  // The machine this was found on. Node's own default here is about 2 GB,
  // which is half of everything Home Assistant also has to live in.
  assert.equal(heapBudgetMb(4 * GB), 1024);
  assert.equal(heapBudgetMb(8 * GB), 1024, 'capped: more heap buys nothing');
  assert.equal(heapBudgetMb(2 * GB), 512);

  // A floor, because a Magpie that cannot load its models is worse than one
  // taking slightly more than its share of a small machine.
  assert.equal(heapBudgetMb(512 * 1024 * 1024), 192);
  assert.equal(heapBudgetMb(0), 192);

  // Never above the cap, never below the floor, whatever it is handed.
  for (const gb of [1, 3, 6, 12, 32, 64]) {
    const mb = heapBudgetMb(gb * GB);
    assert.ok(mb >= 192 && mb <= 1024, `${gb} GB gave ${mb} MB`);
  }
});

/**
 * The override exists so that an abort loop can be stopped from the add-on's
 * configuration rather than by waiting for a release. It is a stopgap for a
 * bug, which is why it is bounded at both ends and why nonsense is ignored
 * rather than obeyed.
 */
test('a configured budget wins, within limits', () => {
  assert.equal(heapBudgetMb(4 * GB, 1024), 1024);
  assert.equal(heapBudgetMb(4 * GB, 192), 192);
  assert.equal(heapBudgetMb(4 * GB, 4096), 4096);

  // 0 is how the add-on spells "work it out yourself", and anything else
  // unusable is treated the same way.
  assert.equal(heapBudgetMb(4 * GB, 0), 1024);
  assert.equal(heapBudgetMb(4 * GB, undefined), 1024);
  assert.equal(heapBudgetMb(4 * GB, Number.NaN), 1024);
  assert.equal(heapBudgetMb(4 * GB, -1), 1024);
  // Below the floor the models will not load; above the ceiling is a machine
  // this was never meant to be asked about.
  assert.equal(heapBudgetMb(4 * GB, 64), 1024);
  assert.equal(heapBudgetMb(4 * GB, 99_999), 1024);
});

test('pressure is measured against the limit, not an absolute figure', () => {
  const at = (used, limit) => ({ rss: used, heapUsed: used, heapLimit: limit, external: 0 });

  assert.equal(isUnderPressure(at(100, 1000)), false);
  assert.equal(isUnderPressure(at(900, 1000)), true);
  // 400 MB is alarming on a small budget and unremarkable on a large one, so
  // the figure alone cannot decide it.
  assert.equal(isUnderPressure(at(400, 450)), true);
  assert.equal(isUnderPressure(at(400, 2000)), false);
  // An unknown limit is not a reason to cry wolf on every report.
  assert.equal(isUnderPressure(at(400, 0)), false);
});

test('the report names the numbers a person needs', () => {
  const line = describeMemory({
    rss: 600 * 1024 * 1024,
    heapUsed: 300 * 1024 * 1024,
    heapLimit: 512 * 1024 * 1024,
    external: 48 * 1024 * 1024,
  });
  assert.match(line, /600 MB resident/);
  assert.match(line, /heap 300 MB of 512 MB/);
  assert.match(line, /59% of its budget/);
  assert.match(line, /48 MB in buffers/);
});

test('the watch warns rather than whispers when memory is nearly gone', () => {
  const said = { debug: [], warn: [] };
  const log = {
    debug: (m) => said.debug.push(m),
    info() {},
    warn: (m) => said.warn.push(m),
    error() {},
  };

  const calm = { rss: 1, heapUsed: 10, heapLimit: 1000, external: 1 };
  let stop = startMemoryWatch({ log, read: () => calm });
  stop();
  assert.equal(said.warn.length, 0);
  assert.equal(said.debug.length, 1, 'reports once at startup, not only after ten minutes');

  const tight = { rss: 1, heapUsed: 990, heapLimit: 1000, external: 1 };
  stop = startMemoryWatch({ log, read: () => tight });
  stop();
  assert.equal(said.warn.length, 1);
  // The warning has to say what happens next, because what happens next
  // leaves no log line of its own.
  assert.match(said.warn[0], /without warning/);
});

/**
 * Why the watch samples far more often than it speaks.
 *
 * It used to do both every ten minutes, and when the heap really did run out
 * the process lived about twenty minutes per start: two samples, both taken
 * while the figure was still comfortable. The add-on log said nothing at all
 * about memory before V8 aborted, and the only evidence that the heap was the
 * problem was the Supervisor reporting exit code 134.
 *
 * The policy is a pure function so it can be driven a sample at a time with a
 * clock that does what it is told.
 */
const calm = { rss: 1, heapUsed: 100, heapLimit: 1000, external: 1 };
const tight = { rss: 1, heapUsed: 900, heapLimit: 1000, external: 1 };

test('a healthy install is sampled often and reported rarely', () => {
  let state = freshWatchState();
  let clock = 0;
  const spoken = [];

  // Twenty-one samples at thirty seconds: ten minutes and one tick.
  for (let i = 0; i <= 20; i += 1) {
    const verdict = considerSample(calm, state, clock);
    state = verdict.state;
    if (verdict.level !== 'silent') spoken.push({ at: clock, level: verdict.level });
    clock += 30_000;
  }

  // The startup line, then one more as the ten minutes elapse. Not twenty-one.
  assert.deepEqual(spoken, [
    { at: 0, level: 'debug' },
    { at: 600_000, level: 'debug' },
  ]);
});

test('a climbing heap is warned about at once, then once a minute', () => {
  let state = freshWatchState();
  let clock = 0;
  const warned = [];

  // Five minutes of calm first, so the ten-minute report is not due: a
  // crossing must not have to wait for it.
  for (let i = 0; i < 10; i += 1) {
    state = considerSample(calm, state, clock).state;
    clock += 30_000;
  }
  assert.equal(clock, 300_000);

  // Then the heap fills, and stays full for five minutes.
  for (let i = 0; i < 10; i += 1) {
    const verdict = considerSample(tight, state, clock);
    state = verdict.state;
    if (verdict.level === 'warn') warned.push(clock);
    clock += 30_000;
  }

  // Immediately, then every minute: six warnings over five minutes, the first
  // of them the moment pressure appeared rather than at the next report.
  assert.deepEqual(warned, [300_000, 360_000, 420_000, 480_000, 540_000]);
  assert.match(
    considerSample(tight, freshWatchState(), 0).message,
    /without warning/,
  );
});

test('falling back under the limit, then rising again, warns again', () => {
  let state = freshWatchState();
  let warnings = 0;

  const show = (snapshot, at) => {
    const verdict = considerSample(snapshot, state, at);
    state = verdict.state;
    if (verdict.level === 'warn') warnings += 1;
  };

  show(tight, 0);
  assert.equal(warnings, 1);
  // A collection brings it back down. Seconds later it is high again — and
  // that is a new crossing, not a repeat, so it is not held back by the
  // once-a-minute rule.
  show(calm, 5_000);
  show(tight, 10_000);
  assert.equal(warnings, 2);
});

/**
 * The counts on the memory line.
 *
 * Added because two memory lines ten minutes apart said the heap had grown
 * 241 MB and gave no hint where it had gone. A figure for the heap says there
 * is a problem; naming the collection that holds it is what ends the hunt.
 */
const healthy = {
  rss: 400 * 1024 * 1024,
  heapUsed: 100 * 1024 * 1024,
  heapLimit: 998 * 1024 * 1024,
  external: 40 * 1024 * 1024,
};

function captureOneLine(opts) {
  const lines = [];
  const log = {
    debug: (m) => lines.push(['debug', m]),
    warn: (m) => lines.push(['warn', m]),
    info: () => {},
    error: () => {},
  };
  // The watch samples once on the way in, which is the line under test. The
  // interval is unreffed and cleared immediately so nothing else fires.
  startMemoryWatch({ log, read: () => healthy, now: () => 0, ...opts })();
  assert.equal(lines.length, 1);
  return lines[0];
}

test('the memory line names the collections it was given', () => {
  const [level, message] = captureOneLine({
    counts: () => ({ openEvents: 3, tracks: 7, seen: 34018 }),
  });
  assert.equal(level, 'debug');
  assert.match(message, /heap 100 MB/);
  assert.match(message, /openEvents 3, tracks 7, seen 34018$/);
});

test('no counts leaves the line exactly as it was', () => {
  const [, withNone] = captureOneLine({});
  const [, withEmpty] = captureOneLine({ counts: () => ({}) });
  assert.equal(withEmpty, withNone);
  assert.equal(withNone, describeMemory(healthy));
});

test('instrumentation that throws does not cost us the memory figure', () => {
  const [level, message] = captureOneLine({
    counts: () => {
      throw new Error('a worker was replaced mid-sample');
    },
  });
  assert.equal(level, 'debug');
  assert.equal(message, describeMemory(healthy));
});
