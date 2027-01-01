/**
 * Holding a recent frame, so the face path is not looking seconds too late.
 *
 * The bug these guard against produced no error and no warning. A crop taken
 * at exactly the right coordinates of a frame seven seconds after the
 * detection is a picture of empty road, and the log reads `0 face(s)` — the
 * same thing it reads when nobody was there. So the two pieces of logic that
 * decide *which* frame gets cropped are tested directly, because nothing
 * downstream will ever complain about them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  splitJpegs,
  nearestFrame,
  nearestFrames,
  KEEP_FRAMES,
  KEEP_MS,
  keepRecent,
  SEARCH_BEFORE_MS,
  SEARCH_AFTER_MS,
} from '../plugins/recognise-faces/dist/warm.js';

/** The reach the face hunt actually uses. */
const reach = { beforeMs: SEARCH_BEFORE_MS, afterMs: SEARCH_AFTER_MS };
/** The old symmetric window, for the cases that are about the guard itself. */
const within = (ms) => ({ beforeMs: ms, afterMs: ms });

/** A stand-in JPEG: the real markers, arbitrary innards. */
const jpeg = (body) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(body), Buffer.from([0xff, 0xd9])]);

test('splitJpegs cuts concatenated frames apart', () => {
  const a = jpeg('one');
  const b = jpeg('two');
  const { frames, rest } = splitJpegs(Buffer.concat([a, b]));
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], a);
  assert.deepEqual(frames[1], b);
  assert.equal(rest.length, 0);
});

test('splitJpegs holds back a frame that has not finished arriving', () => {
  const whole = jpeg('done');
  const partial = Buffer.from([0xff, 0xd8, 0xff, 0x11, 0x22]);
  const { frames, rest } = splitJpegs(Buffer.concat([whole, partial]));
  assert.equal(frames.length, 1);
  assert.deepEqual(rest, partial);
});

test('splitJpegs emits a frame as soon as its end marker lands', () => {
  // The point of splitting on end-of-image rather than the next start: a
  // frame must not wait for its successor, which on a keyframe-only stream
  // would be a whole GOP later and put the staleness straight back.
  const { frames } = splitJpegs(jpeg('alone'));
  assert.equal(frames.length, 1);
});

test('splitJpegs drops debris that does not start a frame', () => {
  const junk = Buffer.from([0x00, 0x01, 0xff, 0xd9]);
  const good = jpeg('real');
  const { frames } = splitJpegs(Buffer.concat([junk, good]));
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], good);
});

test('splitJpegs returns nothing when no frame has ended yet', () => {
  const partial = Buffer.from([0xff, 0xd8, 0xff, 0x01]);
  const { frames, rest } = splitJpegs(partial);
  assert.equal(frames.length, 0);
  assert.deepEqual(rest, partial);
});

test('nearestFrame reaches backwards, not merely to the newest frame', () => {
  // This is the fix in one assertion. The event is announced at 10_000; the
  // camera frame worth looking at went past at 9_800, and a newer one has
  // arrived since. Taking the newest is what the old fetch effectively did.
  const frames = [
    { at: 4_000, jpeg: Buffer.from('old') },
    { at: 9_800, jpeg: Buffer.from('wanted') },
    { at: 13_000, jpeg: Buffer.from('newest') },
  ];
  assert.equal(nearestFrame(frames, 10_000, 6_000).jpeg.toString(), 'wanted');
});

test('nearestFrame refuses a frame that is too far from the moment', () => {
  const frames = [{ at: 1_000, jpeg: Buffer.from('ancient') }];
  assert.equal(nearestFrame(frames, 60_000, 6_000), undefined);
});

test('nearestFrame has nothing to offer before any frame has arrived', () => {
  assert.equal(nearestFrame([], 10_000, 6_000), undefined);
});

test('keepRecent bounds how many frames are held', () => {
  const frames = Array.from({ length: 40 }, (_, i) => ({ at: 1_000 + i, jpeg: Buffer.from(String(i)) }));
  const kept = keepRecent(frames, 1_040);
  // Against the constant, not a number copied from it: this assertion was
  // written as `<= 6` and went red the day the cap was raised, which told
  // us nothing about whether the bound still held.
  assert.ok(kept.length <= KEEP_FRAMES, `kept ${kept.length}`);
  // The newest survive: those are the ones an event can still reach.
  assert.equal(kept.at(-1).jpeg.toString(), '39');
});

test('keepRecent drops frames older than the window but never the last one', () => {
  const old = [{ at: 1_000, jpeg: Buffer.from('ancient') }];
  assert.equal(keepRecent(old, 1_000 + KEEP_MS * 3).length, 1, 'one stale frame beats none');

  const mixed = [
    { at: 1_000, jpeg: Buffer.from('stale') },
    { at: 1_000 + KEEP_MS, jpeg: Buffer.from('fresh') },
  ];
  // One past the window, not exactly on it: a frame whose age equals
  // KEEP_MS is still inside, and asserting otherwise tests the wrong edge.
  const kept = keepRecent(mixed, 1_000 + KEEP_MS + 1);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].jpeg.toString(), 'fresh');
});

test('keepRecent drops the stale but never empties the store', () => {
  const frames = [
    { at: 1_000, jpeg: Buffer.from('ancient') },
    { at: 2_000, jpeg: Buffer.from('also ancient') },
  ];
  const kept = keepRecent(frames, 500_000);
  // One is left on purpose: a stale frame whose age the log reports beats
  // falling back to a fetch, which is staler again.
  assert.equal(kept.length, 1);
  assert.equal(kept[0].jpeg.toString(), 'also ancient');
});

test('nearestFrames offers several, closest first', () => {
  // One frame is too thin a basis: only keyframes are kept, so a walk past
  // the drive lands in some and not others.
  const frames = [
    { at: 1000, jpeg: Buffer.from('a') },
    { at: 5000, jpeg: Buffer.from('b') },
    { at: 7000, jpeg: Buffer.from('c') },
    { at: 9000, jpeg: Buffer.from('d') },
  ];
  const picked = nearestFrames(frames, 6000, within(6000), 3);
  assert.deepEqual(picked.map((f) => f.at), [5000, 7000, 9000]);
});

test('nearestFrames reaches backwards further than forwards', () => {
  // Not symmetry for its own sake. The event is late news: the camera
  // decides somebody is there and then says so, and the frames worth
  // searching are the ones from before it spoke.
  const frames = [
    { at: 4000, jpeg: Buffer.from('a') },
    { at: 8000, jpeg: Buffer.from('b') },
  ];
  assert.deepEqual(nearestFrames(frames, 5000, within(6000), 2).map((f) => f.at), [4000, 8000]);
});

test('the search reaches back over every frame held, not a third of them', () => {
  // The regression that cost 2.4.0. Six keyframes at a four-second GOP span
  // twenty seconds; the reach was six, so most of them could never be looked
  // at however high the frame limit was set. The event sits at the newest
  // frame because that is when the camera got round to mentioning anybody,
  // which is the worst case: the reach forward is spent on frames that do
  // not exist yet.
  const at = 20_000;
  const frames = [0, 4000, 8000, 12_000, 16_000, 20_000].map((t) => ({
    at: t,
    jpeg: Buffer.alloc(0),
  }));
  assert.equal(nearestFrames(frames, at, within(6000), 6).length, 2);
  assert.equal(nearestFrames(frames, at, reach, 6).length, 6);
});

test('the search still refuses frames from before the ones held', () => {
  // Widening the reach is not the same as removing it. A frame from a
  // minute earlier is a picture of a different occasion.
  const frames = [
    { at: 0, jpeg: Buffer.from('old') },
    { at: 58_000, jpeg: Buffer.from('near') },
  ];
  assert.deepEqual(nearestFrames(frames, 60_000, reach, 6).map((f) => f.at), [58_000]);
});

test('the search does not reach far forwards', () => {
  // Frames from after the event are mostly the drive once they have gone,
  // and each one costs a run of the detector.
  const frames = [{ at: 30_000, jpeg: Buffer.from('later') }];
  assert.deepEqual(nearestFrames(frames, 10_000, reach, 6), []);
  assert.equal(SEARCH_AFTER_MS < SEARCH_BEFORE_MS, true);
});

test('nearestFrames refuses frames too far from the moment', () => {
  // The same guard nearestFrame has, and for the same reason: a frame from
  // minutes ago handed back as though it were the moment is how crops of
  // empty tarmac happen.
  const frames = [
    { at: 1000, jpeg: Buffer.from('a') },
    { at: 60000, jpeg: Buffer.from('b') },
  ];
  assert.deepEqual(nearestFrames(frames, 60500, within(6000), 3).map((f) => f.at), [60000]);
});

test('nearestFrames gives back nothing when nothing is near', () => {
  assert.deepEqual(nearestFrames([{ at: 0, jpeg: Buffer.from('a') }], 99000, within(6000), 3), []);
  assert.deepEqual(nearestFrames([], 1000, within(6000), 3), []);
});

test('nearestFrames honours the limit', () => {
  const frames = [1000, 1100, 1200, 1300, 1400].map((at) => ({ at, jpeg: Buffer.alloc(0) }));
  assert.equal(nearestFrames(frames, 1200, within(6000), 3).length, 3);
});
