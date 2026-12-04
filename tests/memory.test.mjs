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
import { describeMemory, isUnderPressure, startMemoryWatch } from '../packages/core/dist/memory.js';

const GB = 1024 * 1024 * 1024;

test('the heap budget leaves the rest of the machine room', () => {
  // The machine this was found on. Node's own default here is about 2 GB,
  // which is half of everything Home Assistant also has to live in.
  assert.equal(heapBudgetMb(4 * GB), 512);
  assert.equal(heapBudgetMb(8 * GB), 768, 'capped: more heap buys nothing');
  assert.equal(heapBudgetMb(2 * GB), 256);

  // A floor, because a Magpie that cannot load its models is worse than one
  // taking slightly more than its share of a small machine.
  assert.equal(heapBudgetMb(512 * 1024 * 1024), 192);
  assert.equal(heapBudgetMb(0), 192);

  // Never above the cap, never below the floor, whatever it is handed.
  for (const gb of [1, 3, 6, 12, 32, 64]) {
    const mb = heapBudgetMb(gb * GB);
    assert.ok(mb >= 192 && mb <= 768, `${gb} GB gave ${mb} MB`);
  }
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
