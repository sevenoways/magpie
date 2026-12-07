/**
 * The event-window index.
 *
 * It replaces a linear `some(...)` over every event in the retention period,
 * asked once per segment. The answers must be identical to the scan it
 * replaces — a wrong "no" here deletes footage of an event, which is silent
 * loss of exactly the footage worth keeping — so these check it against the
 * obvious implementation on random data as well as by hand.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { WindowIndex } from '../packages/pipeline/dist/windows.js';

const linear = (windows, from, to) => windows.some((w) => w.from <= to && w.to >= from);

test('an empty set of windows overlaps nothing', () => {
  const idx = new WindowIndex([]);
  assert.equal(idx.size, 0);
  assert.equal(idx.overlaps(0, 1_000_000), false);
});

test('touching at an endpoint counts as overlapping', () => {
  const idx = new WindowIndex([{ from: 100, to: 200 }]);
  // The scan this replaces used <= and >=, so a segment ending exactly as an
  // event begins is covered. Keeping that matters more than whether it is the
  // nicer convention: changing it would quietly change what gets deleted.
  assert.equal(idx.overlaps(200, 300), true);
  assert.equal(idx.overlaps(0, 100), true);
  assert.equal(idx.overlaps(201, 300), false);
  assert.equal(idx.overlaps(0, 99), false);
});

test('a window buried inside an earlier, longer one is still found', () => {
  // The case a naive binary search gets wrong: sorted by start, the long
  // window comes first, and a later query only looks at the last window
  // starting before it. Without the prefix maximum this answers "no".
  const idx = new WindowIndex([
    { from: 0, to: 10_000 },
    { from: 100, to: 200 },
  ]);
  assert.equal(idx.overlaps(5_000, 6_000), true);
});

test('windows given out of order are sorted, not trusted', () => {
  const idx = new WindowIndex([
    { from: 900, to: 950 },
    { from: 100, to: 200 },
    { from: 500, to: 600 },
  ]);
  assert.equal(idx.overlaps(550, 560), true);
  assert.equal(idx.overlaps(300, 400), false);
  assert.equal(idx.overlaps(920, 930), true);
});

test('it agrees with the linear scan it replaces, on random data', () => {
  // A fixed sequence, so a failure is reproducible.
  let seed = 20261207;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };

  for (let round = 0; round < 50; round += 1) {
    const windows = [];
    const count = Math.floor(rnd() * 40);
    for (let i = 0; i < count; i += 1) {
      const from = Math.floor(rnd() * 10_000);
      windows.push({ from, to: from + Math.floor(rnd() * 2_000) });
    }
    const idx = new WindowIndex(windows);
    for (let q = 0; q < 200; q += 1) {
      const from = Math.floor(rnd() * 12_000) - 1_000;
      const to = from + Math.floor(rnd() * 500);
      assert.equal(
        idx.overlaps(from, to),
        linear(windows, from, to),
        `round ${round}, query ${from}..${to} over ${JSON.stringify(windows)}`,
      );
    }
  }
});

test('it is quick enough for an archive, which is the whole point', () => {
  // The install this came from: 15,827 event windows, 33,870 segments.
  const windows = [];
  const now = Date.now();
  for (let i = 0; i < 15_827; i += 1) {
    const at = now - Math.floor((i / 15_827) * 30 * 86_400_000);
    windows.push({ from: at - 15_000, to: at + 15_000 });
  }
  const idx = new WindowIndex(windows);

  const started = Date.now();
  let hits = 0;
  for (let i = 0; i < 33_870; i += 1) {
    const at = now - Math.floor((i / 33_870) * 4 * 86_400_000);
    if (idx.overlaps(at, at + 10_000)) hits += 1;
  }
  const ms = Date.now() - started;

  assert.ok(hits > 0, 'the fixture should produce some overlaps');
  // The linear version is 536 million comparisons and takes tens of seconds
  // on a Raspberry Pi. A generous bound here still fails loudly if someone
  // puts the scan back.
  assert.ok(ms < 1_000, `took ${ms}ms`);
});
