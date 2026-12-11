/**
 * Staying live by throwing frames away.
 *
 * The bug behind this was invisible from inside: every frame was processed,
 * nothing errored, and the only symptom was that detections described where
 * somebody had been a minute earlier. Measured against the clock burnt into
 * the camera's own picture, the detect stream drifted 4s, 12s, 18s, then 68s
 * behind before ffmpeg gave up and respawned.
 *
 * So the one rule worth pinning down is that a backlog is discarded rather
 * than worked through, and that the value which survives is the newest.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { LatestOnly } from '../packages/pipeline/dist/latest.js';

/** A scheduler that runs only when told, so timing is not a race. */
function manual() {
  const queued = [];
  const schedule = (run) => queued.push(run);
  return { schedule, flush: () => { const all = queued.splice(0); for (const run of all) run(); } };
}

test('a backlog collapses to its newest frame', () => {
  const seen = [];
  const { schedule, flush } = manual();
  const frames = new LatestOnly((f) => seen.push(f), schedule);

  for (const f of ['a', 'b', 'c', 'd']) frames.offer(f);
  flush();

  assert.deepEqual(seen, ['d']);
  assert.equal(frames.droppedCount, 3);
});

test('nothing is dropped when the consumer keeps up', () => {
  const seen = [];
  const { schedule, flush } = manual();
  const frames = new LatestOnly((f) => seen.push(f), schedule);

  // The healthy case: each frame is taken before the next arrives, which is
  // how this behaves whenever processing is faster than the camera.
  for (const f of ['a', 'b', 'c']) {
    frames.offer(f);
    flush();
  }

  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.equal(frames.droppedCount, 0);
});

test('a burst of frames schedules one drain, not one each', () => {
  let scheduled = 0;
  const queued = [];
  const frames = new LatestOnly(
    () => {},
    (run) => {
      scheduled += 1;
      queued.push(run);
    },
  );

  // Everything readable in one go, which is what a catch-up burst looks
  // like. Scheduling per frame would be the backlog again, wearing a hat.
  for (const f of ['a', 'b', 'c', 'd']) frames.offer(f);
  assert.equal(scheduled, 1);

  // And the next burst schedules again, rather than wedging after the first.
  for (const run of queued.splice(0)) run();
  frames.offer('e');
  assert.equal(scheduled, 2);
});

test('clearing throws away what was waiting', () => {
  const seen = [];
  const { schedule, flush } = manual();
  const frames = new LatestOnly((f) => seen.push(f), schedule);

  frames.offer('stale');
  assert.equal(frames.waiting, true);
  // A stream that dropped: the held frame is from before the disconnection,
  // and on a camera it also points into a buffer about to be reused.
  frames.clear();
  flush();

  assert.deepEqual(seen, []);
  assert.equal(frames.waiting, false);
});

test('it comes back to life after a clear', () => {
  const seen = [];
  const { schedule, flush } = manual();
  const frames = new LatestOnly((f) => seen.push(f), schedule);

  frames.offer('stale');
  frames.clear();
  flush();
  frames.offer('fresh');
  flush();

  assert.deepEqual(seen, ['fresh']);
});

test('by default it waits a turn rather than running inline', async () => {
  const seen = [];
  const frames = new LatestOnly((f) => seen.push(f));
  frames.offer('a');
  frames.offer('b');
  // Nothing yet: running inline is what walked the backlog one frame at a
  // time, so the default must not do it.
  assert.deepEqual(seen, []);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, ['b']);
});
