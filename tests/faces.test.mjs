/**
 * Face decoding and matching.
 *
 * The decoder turns ~5,500 anchors into boxes, and it is the kind of
 * arithmetic that is wrong in ways that still look plausible — a box a few
 * pixels adrift crops the wrong part of a face and quietly makes everyone
 * resemble everyone else. So the box is computed by hand here.
 *
 * The matching is tested for the mistake that matters: calling a stranger by
 * a household member's name.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeFaces,
  intersectionOverUnion,
  suppressOverlaps,
} from '../plugins/recognise-faces/dist/yunet.js';
import {
  DEFAULT_THRESHOLD,
  LEARN_THRESHOLD,
  bestMatch,
  isUsefulExample,
  alignPhotos,
  removeExample,
  normalise,
  similarity,
} from '../plugins/recognise-faces/dist/people.js';
import {
  cropFromStream,
  faceViewBox,
  headBox,
  LIVE_MARGIN,
  pickFullStream,
  squareHeadFilter,
} from '../plugins/recognise-faces/dist/frames.js';
import createFacePlugin, { spanOf } from '../plugins/recognise-faces/dist/index.js';
import { zoneVerdict } from '../plugins/recognise-faces/dist/zones.js';
import {
  TEMPLATE_112,
  alignedCrop,
  landmarksUsable,
  rollOf,
  scaleOf,
  similarityFrom,
} from '../plugins/recognise-faces/dist/align.js';
import {
  MIN_RANGE,
  describe as describeLight,
  exposureOf,
  stretch,
} from '../plugins/recognise-faces/dist/light.js';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  capFromSettings,
  DEFAULT_MAX_UNKNOWN,
  MAX_MAX_UNKNOWN,
  newestFirst,
} from '../plugins/recognise-faces/dist/queue.js';

/** Empty outputs for every stride, with one anchor made interesting. */
function outputsWith(level, index, { cls, obj, bbox, kps }) {
  const sizes = [80 * 80, 40 * 40, 20 * 20]; // 640 / 8, / 16, / 32
  const make = (per) => sizes.map((n) => new Float32Array(n * per));
  const out = { cls: make(1), obj: make(1), bbox: make(4), kps: make(10) };
  out.cls[level][index] = cls;
  out.obj[level][index] = obj;
  for (let i = 0; i < 4; i += 1) out.bbox[level][index * 4 + i] = bbox[i];
  for (let i = 0; i < 10; i += 1) out.kps[level][index * 10 + i] = kps[i] ?? 0;
  return out;
}

test('an anchor becomes a box in input pixels', () => {
  // Stride 16, so 40 columns. Anchor 85 is row 2, column 5.
  // cx = (5 + 0.5) * 16 = 88, cy = (2 + 0.25) * 16 = 36
  // w  = exp(0) * 16 = 16, h = exp(0.5) * 16 = 26.38
  const outputs = outputsWith(1, 85, {
    cls: 1,
    obj: 1,
    bbox: [0.5, 0.25, 0, 0.5],
    kps: [0.5, 0.25],
  });

  const [face] = decodeFaces(outputs, 640, 640, 0.5);
  assert.ok(face, 'a face above the threshold is returned');
  assert.equal(Math.round(face.width), 16);
  assert.equal(Math.round(face.height), 26);
  // The box is centred on the anchor, not anchored at its corner.
  assert.equal(Math.round(face.x + face.width / 2), 88);
  assert.equal(Math.round(face.y + face.height / 2), 36);
  // Landmarks come back in the same coordinates as the box.
  assert.equal(Math.round(face.landmarks[0].x), 88);
  assert.equal(face.landmarks.length, 5);
});

test('the score is the geometric mean of both heads', () => {
  // Either head alone is confident about texture that merely looks facelike.
  const outputs = outputsWith(0, 10, { cls: 0.81, obj: 0.49, bbox: [0, 0, 0, 0], kps: [] });
  const [face] = decodeFaces(outputs, 640, 640, 0.1);
  assert.ok(Math.abs(face.score - Math.sqrt(0.81 * 0.49)) < 1e-6);

  // And one head at zero means no face, however sure the other is.
  const silent = outputsWith(0, 10, { cls: 1, obj: 0, bbox: [0, 0, 0, 0], kps: [] });
  assert.deepEqual(decodeFaces(silent, 640, 640, 0.1), []);
});

test('one face at several strides comes back once', () => {
  const near = (x) => ({ x, y: 100, width: 50, height: 50, score: 0.9, landmarks: [] });
  const faces = [
    { ...near(100), score: 0.95 },
    { ...near(104), score: 0.9 },
    { ...near(98), score: 0.8 },
    { ...near(400), score: 0.85 },
  ];

  const kept = suppressOverlaps(faces, 0.3);
  assert.equal(kept.length, 2, 'the cluster collapses, the distant face survives');
  assert.equal(kept[0].score, 0.95, 'and the best of the cluster is the one kept');
  assert.equal(kept[1].x, 400);
});

test('overlap is measured, not guessed', () => {
  const a = { x: 0, y: 0, width: 10, height: 10, score: 1, landmarks: [] };
  assert.equal(intersectionOverUnion(a, a), 1);
  assert.equal(intersectionOverUnion(a, { ...a, x: 100 }), 0, 'no overlap at all');
  // Half of each box, so a quarter of their union… 50/150.
  assert.ok(Math.abs(intersectionOverUnion(a, { ...a, x: 5 }) - 1 / 3) < 1e-6);
});

test('a stranger is left unnamed rather than called someone else', () => {
  const alice = {
    id: 'a',
    name: 'Alice',
    createdAt: 0,
    embeddings: [normalise([1, 0, 0, 0]), normalise([0.9, 0.1, 0, 0])],
  };
  const bob = { id: 'b', name: 'Bob', createdAt: 0, embeddings: [normalise([0, 1, 0, 0])] };

  // Close to one of Alice's examples.
  const match = bestMatch(normalise([0.95, 0.05, 0, 0]), [alice, bob]);
  assert.equal(match?.person.name, 'Alice');
  assert.ok(match.similarity > 0.9);

  // Someone resembling neither comes back as nobody, not as the nearest.
  const stranger = bestMatch(normalise([0, 0, 1, 0]), [alice, bob]);
  assert.equal(stranger, undefined);

  // And the threshold is well clear of SFace's own benchmark figure, because
  // greeting a stranger by name is worse than saying nothing.
  assert.ok(DEFAULT_THRESHOLD > 0.363);
});

test('the threshold sits above what two different people score', () => {
  // Both numbers are measured, not chosen. The galleries on disk when a
  // stranger was called Aji at 46% held one person named from photographs
  // whose examples resembled each other at 0.57 to 0.61, and a closest pair
  // between the two known people of 0.45 — which was the threshold itself.
  const BETWEEN_PEOPLE = 0.45;
  const SAME_PERSON = 0.57;

  assert.ok(
    DEFAULT_THRESHOLD > BETWEEN_PEOPLE,
    'two different people scored this much; a name must need more',
  );
  assert.ok(
    DEFAULT_THRESHOLD < SAME_PERSON,
    'the same person in another light scores this much and must still be named',
  );
  // And still well clear of SFace's own benchmark figure, which is tuned for
  // a world where a miss and a false match cost the same. Here they do not.
  assert.ok(DEFAULT_THRESHOLD > 0.363);
});

test('learning demands more than speaking a name does', () => {
  // The gallery that produced the false match taught itself five of its six
  // examples, each from a sighting that had just scraped past the threshold.
  // Measured afterwards they resembled each other at 0.12 to 0.55: by the
  // module's own definition, mostly not the same person.
  assert.ok(
    LEARN_THRESHOLD > DEFAULT_THRESHOLD,
    'a face good enough to announce is not good enough to keep for ever',
  );
  assert.ok(LEARN_THRESHOLD >= 0.6, 'at or above the band the same person scores in');
});

test('a person is judged by their closest example, not their average', () => {
  // Daylight and infra-red of the same person average into something that
  // resembles neither — and resembles other people more than it should.
  const person = {
    id: 'p',
    name: 'Sam',
    createdAt: 0,
    embeddings: [normalise([1, 0, 0, 0]), normalise([0, 0, 1, 0])],
  };
  const match = bestMatch(normalise([0, 0, 1, 0]), [person]);
  assert.equal(match?.person.name, 'Sam');
  assert.ok(match.similarity > 0.99, 'matched against the near example, not the mean');
});

test('near-duplicate examples are not worth keeping', () => {
  const person = { id: 'p', name: 'Sam', createdAt: 0, embeddings: [normalise([1, 0, 0, 0])] };

  assert.equal(isUsefulExample(normalise([0.999, 0.01, 0, 0]), person), false, 'the same frame again');
  assert.equal(isUsefulExample(normalise([0.6, 0.8, 0, 0]), person), true, 'a different angle');

  // And there is a ceiling, or a busy doorway fills the list in an afternoon.
  const crowded = { ...person, embeddings: Array.from({ length: 12 }, () => normalise([1, 0, 0, 0])) };
  assert.equal(isUsefulExample(normalise([0, 1, 0, 0]), crowded), false);
});

test('similarity is a dot product of unit vectors', () => {
  assert.ok(Math.abs(similarity(normalise([3, 0]), normalise([9, 0])) - 1) < 1e-9);
  assert.ok(Math.abs(similarity(normalise([1, 0]), normalise([0, 1]))) < 1e-9);
  // A zero vector cannot be normalised, and must not produce NaN downstream.
  assert.deepEqual(normalise([0, 0]), [0, 0]);
  assert.equal(similarity(normalise([0, 0]), normalise([1, 0])), 0);
});

/**
 * Showing a face at a size somebody can judge.
 *
 * The queue used to offer a 64-pixel square and ask who it was. These cover
 * the geometry behind the bigger crop: a square that holds the hair and
 * collar a person is recognised by, and that stays inside the picture however
 * close to its edge the face was found.
 */
test('the face view keeps its size wherever in the frame the face is', () => {
  const image = { width: 640, height: 480 };
  const face = { x: 300, y: 200, width: 100, height: 120 };

  // A 60% margin on the longer side: 120 * 1.6 = 192, square, centred.
  const middle = faceViewBox(face, image, 0.6);
  assert.equal(middle.width, 192);
  assert.equal(middle.height, 192);
  assert.equal(middle.left, 350 - 96);
  assert.equal(middle.top, 260 - 96);

  // Hard against the top-left. It slides back inside rather than shrinking,
  // because a face at the edge deserves the same look as one in the middle.
  const corner = faceViewBox({ x: 0, y: 0, width: 100, height: 120 }, image, 0.6);
  assert.equal(corner.left, 0);
  assert.equal(corner.top, 0);
  assert.equal(corner.width, 192, 'same size, moved — not cropped smaller');

  // And against the bottom-right, where the old arithmetic ran off the end
  // and handed ffmpeg a crop wider than what was left of the image.
  const far = faceViewBox({ x: 600, y: 440, width: 100, height: 120 }, image, 0.6);
  assert.equal(far.left + far.width, 640);
  assert.equal(far.top + far.height, 480);
  assert.ok(far.left >= 0 && far.top >= 0);
});

test('the face view never asks for more picture than there is', () => {
  // A face filling a small crop: the square wants 320 pixels and there are
  // 200. Asking ffmpeg for the larger one yields nothing at all.
  const box = faceViewBox({ x: 10, y: 10, width: 180, height: 180 }, { width: 200, height: 200 }, 0.6);
  assert.equal(box.width, 200);
  assert.equal(box.height, 200);
  assert.equal(box.left, 0);
  assert.equal(box.top, 0);
});

/**
 * Which forty faces are kept.
 *
 * The queue is bounded, and it used to be ordered by the order faces were
 * added. That held while faces arrived as they happened, and broke the first
 * time anything scanned stored footage: the scan walks backwards through the
 * archive, so each face it found went in front of the one before it and the
 * trim threw away the newest. A scan of a week's events would have left the
 * forty oldest faces and quietly deleted yesterday's.
 */
test('the queue keeps the most recent faces, not the most recently found', () => {
  const day = 24 * 3600 * 1000;
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);

  // Found newest-first, as a backwards scan does: each is older than the last.
  const found = [];
  for (let i = 0; i < 10; i += 1) {
    const face = { id: `f${i}`, at: now - i * day };
    found.push(face);
  }

  const { kept, evicted } = newestFirst(found, 3);
  assert.deepEqual(
    kept.map((f) => f.id),
    ['f0', 'f1', 'f2'],
    'today and the two days before it',
  );
  assert.equal(evicted.length, 7);
  // And the evicted ones come back, so their pictures can be deleted.
  assert.deepEqual(
    evicted.map((f) => f.id),
    ['f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9'],
  );
});

test('a face found late but seen early does not displace a newer one', () => {
  const kept = newestFirst(
    [
      { id: 'yesterday', at: 2_000 },
      // Found afterwards by a scan, but from a week ago.
      { id: 'last-week', at: 1_000 },
    ],
    1,
  );
  assert.deepEqual(
    kept.kept.map((f) => f.id),
    ['yesterday'],
  );
});

test('a queue under the cap is reordered and nothing is thrown away', () => {
  const { kept, evicted } = newestFirst(
    [{ id: 'old', at: 1 }, { id: 'new', at: 3 }, { id: 'mid', at: 2 }],
    40,
  );
  assert.deepEqual(
    kept.map((f) => f.id),
    ['new', 'mid', 'old'],
  );
  assert.deepEqual(evicted, []);
});

/**
 * The cap is a disk budget, so a bad value must not be taken at face value
 * and must not stop face recognition loading either.
 */
test('the cap is read from settings, within reason', () => {
  assert.equal(capFromSettings(undefined), DEFAULT_MAX_UNKNOWN);
  assert.equal(capFromSettings(500), 500);
  assert.equal(capFromSettings(1), 1);
  // Whole faces only.
  assert.equal(capFromSettings(12.7), 12);

  const complaints = [];
  const say = (why) => complaints.push(why);
  // Nonsense falls back rather than failing to load: a typo in a config file
  // should not cost somebody their face recognition.
  assert.equal(capFromSettings('lots', say), DEFAULT_MAX_UNKNOWN);
  assert.equal(capFromSettings(0, say), DEFAULT_MAX_UNKNOWN);
  assert.equal(capFromSettings(-5, say), DEFAULT_MAX_UNKNOWN);
  assert.equal(capFromSettings(Number.NaN, say), DEFAULT_MAX_UNKNOWN);
  assert.equal(complaints.length, 4, 'and says so, once each');

  // Still bounded, because two jpegs are kept per face.
  const clamped = [];
  assert.equal(capFromSettings(1e9, (w) => clamped.push(w)), MAX_MAX_UNKNOWN);
  assert.equal(clamped.length, 1);
});

/**
 * Picking the stream to look at.
 *
 * Getting this wrong is silent and total: the detect stream is 640 wide by
 * definition, so a face in it is the four or five pixels that made this
 * feature find nothing for days. There is no error to see — just an empty
 * list, which is exactly what it looked like before.
 */
test('the full-resolution stream is the one chosen to grab a frame from', () => {
  const main = { name: 'main', url: 'rtsp://cam/main', record: true, width: 5120 };
  const sub = { name: 'sub', url: 'rtsp://cam/sub', detect: true, width: 640 };
  assert.equal(pickFullStream([sub, main]), main);
  assert.equal(pickFullStream([main, sub]), main);

  // No stream says it is for recording: anything that is not the detect
  // stream beats the detect stream.
  assert.equal(pickFullStream([sub, { name: 'hi', url: 'rtsp://cam/hi' }]).name, 'hi');

  // Only a detect stream, so there is no choice to make. Returning it is
  // better than returning nothing: a close face is still findable, and the
  // alternative is never looking at all.
  assert.equal(pickFullStream([sub]), sub);
  assert.equal(pickFullStream([]), undefined);
});

/**
 * The live grab is bounded by its own timer.
 *
 * ffmpeg's RTSP read timeout was renamed between versions, so this path
 * deliberately passes no -timeout at all and relies on the SIGKILL below.
 * That makes the timer load-bearing rather than belt-and-braces: without it a
 * camera that accepts a connection and then says nothing holds the promise,
 * the child and the frame bytes for the life of the process.
 */
test('a camera that never sends a frame does not hang the grab', async () => {
  const started = Date.now();
  await assert.rejects(
    cropFromStream({
      // Nothing is listening here, but the point is that the failure is
      // bounded whichever way it arrives.
      ffmpegPath: 'magpie-no-such-ffmpeg',
      url: 'rtsp://127.0.0.1:1/never',
      box: { x: 0.1, y: 0.1, width: 0.2, height: 0.4 },
      width: 640,
      timeoutMs: 3_000,
    }),
    (err) => err instanceof Error,
  );
  assert.ok(Date.now() - started < 10_000, 'it gave up rather than waiting forever');
});

test('the live margin is the one the square crop was tuned for', () => {
  // It used to be larger, to buy back the second of walking between the
  // detection and the live grab. That was set while the crop was secretly
  // 1.5x wider than tall; with the square honest, the old 0.6 handed the
  // detector 2.2 times the head band and put the face back into the blur.
  assert.equal(LIVE_MARGIN, 0.35);
});

/**
 * Squaring up the head end.
 *
 * Measured on the Pi: cropping the whole person gave the detector a 640x1414
 * picture, which it letterboxes into a 640x640 square — so 55% of what it
 * looked at was padding, and the head was scaled down along with the legs.
 * Every pass read "0 face(s)".
 */
test('the head crop is squared by ffmpeg, on the real frame, not here', () => {
  // This used to assert that headBox itself produced a square, against an
  // assumed 16:9. It held for a 16:9 camera and was wrong for every other
  // one: on the 5120x1920 (8:3) recorder this was written for, the same
  // maths came out 1.5x too wide and the detector read "0 face(s)" for two
  // days. headBox now returns the head band only, and the squaring is an
  // expression in `ih` that ffmpeg evaluates against the actual frame.
  const person = { x: 0.4, y: 0.2, width: 0.1, height: 0.5 };
  const head = headBox(person);

  const filter = squareHeadFilter(head, 640, 0.35);
  const crop = filter.split(/(?<!\\),/).find((part) => part.startsWith('crop='));
  const [w, h] = crop.slice('crop='.length).split(':');
  assert.equal(w, h);

  // The side is a fraction of frame height, so work out what it comes to on
  // the shapes that matter and check it fits inside each of them. The old
  // maths could not state this at all, because it needed an aspect it did
  // not have.
  const sideFraction = person.height * 0.45 * (1 + 2 * 0.35); // 0.3825
  for (const [fw, fh] of [
    [5120, 1920], // the recorder this was written for, 8:3
    [1920, 1080], // ordinary 16:9
    [2560, 2560], // square, which breaks any assumed aspect
  ]) {
    const px = Math.min(sideFraction * fh, fw);
    assert.ok(px <= fw + 1e-9 && px <= fh + 1e-9, `${fw}x${fh} gave a ${px}px side`);
    assert.ok(px > 0, `${fw}x${fh} gave nothing to crop`);
  }
});

test('a head crop never leaves the frame', () => {
  // Hard against each edge, and wider than the frame if the maths is naive.
  for (const person of [
    { x: 0, y: 0, width: 0.05, height: 0.9 },
    { x: 0.97, y: 0.6, width: 0.03, height: 0.4 },
    { x: 0.2, y: 0.95, width: 0.1, height: 0.05 },
    { x: 0, y: 0, width: 1, height: 1 },
  ]) {
    const head = headBox(person);
    assert.ok(head.x >= 0 && head.y >= 0, `x ${head.x}, y ${head.y}`);
    assert.ok(head.x + head.width <= 1 + 1e-9, `right edge ${head.x + head.width}`);
    assert.ok(head.y + head.height <= 1 + 1e-9, `bottom edge ${head.y + head.height}`);
    assert.ok(head.width > 0 && head.height > 0);
  }
});

test('the crop filter is square in real pixels, on any frame shape', () => {
  // The bug that cost two days. Squaring was done here, in fractions of the
  // frame, against an assumed 16:9. The camera records 5120x1920 — 8:3 — and
  // the two differ by exactly 1.5, so every crop came out 640x426 and every
  // pass read "0 face(s)". The fix is to not know the frame's shape: ffmpeg
  // does, so both sides of the square are the same expression in `ih`.
  const filter = squareHeadFilter({ x: 0.2, y: 0.1, width: 0.5, height: 0.2 }, 640, 0.35);
  // Split on unescaped commas only: the expressions carry escaped ones.
  const crop = filter.split(/(?<!\\),/).find((part) => part.startsWith('crop='));
  assert.ok(crop, `no crop in ${filter}`);

  const [w, h] = crop.slice('crop='.length).split(':');
  assert.equal(w, h, 'the two sides must be the same expression to be square');
  assert.ok(w.includes('ih'), `the side must come from the frame height: ${w}`);
  assert.ok(!w.includes('iw*'), `the side must not be derived from the width: ${w}`);
});

test('the crop filter sizes the square from the head band and the margin', () => {
  // head.height * (1 + 2 * margin) = 0.2 * 1.7 = 0.34
  const filter = squareHeadFilter({ x: 0.2, y: 0.1, width: 0.5, height: 0.2 }, 640, 0.35);
  assert.ok(filter.includes('ih*0.3400'), `expected a 0.34 side in ${filter}`);

  // And it never asks for more than the whole frame.
  const huge = squareHeadFilter({ x: 0, y: 0, width: 1, height: 1 }, 640, 2);
  assert.ok(huge.includes('ih*1.0000'), `expected a clamped side in ${huge}`);
});

test('the head band is the top share of the body box, centred on it', () => {
  const body = { x: 0.2, y: 0.1, width: 0.5, height: 0.4 };
  const head = headBox(body);
  assert.ok(Math.abs(head.height - 0.4 * 0.45) < 1e-9, `height ${head.height}`);
  assert.equal(head.y, body.y, 'the head is at the top of the body box');
  assert.ok(
    Math.abs(head.x + head.width / 2 - (body.x + body.width / 2)) < 1e-9,
    'off centre',
  );
});

/**
 * The held frame is the event's picture whether or not anyone was placed in it.
 *
 * 2.3.1 emitted it from inside the crop, below the check for a box. So an
 * event whose person the model could not place emitted nothing, and the core
 * fell back to the live still it grabs on arrival — which, because the
 * camera's AI reports several seconds late, is reliably a picture of an empty
 * driveway. Three events in one evening came out that way, all of somebody
 * who had already walked out of shot.
 *
 * Finding a person in the frame and the frame being the better picture are
 * two different questions. A frame from five seconds before the event always
 * beats one from after it, placed or not.
 */
test('a frame nobody could be placed in is still the picture', async () => {
  const plugin = createFacePlugin();
  const emitted = [];
  const held = { at: 1_000_000 - 4_500, jpeg: Buffer.from('the frame with them in it') };

  plugin.host = {
    log: { debug() {}, info() {}, warn() {}, error() {} },
    config: { ffmpegPath: 'ffmpeg', cameras: [] },
    emit: (name, payload) => emitted.push({ name, payload }),
    getDevice: (id) =>
      id === 'cam1'
        ? { getStreams: async () => [{ name: 'main', url: 'rtsp://cam/main', record: true }] }
        : { detect: async () => [] },
  };
  // No candidates, so the locate pass has nothing to look at and finds no
  // box. That is exactly the case being tested, and it keeps ffmpeg and the
  // model out of it.
  plugin.warm = { nearest: () => held, nearestMany: () => [] };

  await plugin.examineLive({
    id: 'e1',
    cameraId: 'cam1',
    label: 'person',
    startedAt: 1_000_000,
  });

  const snapshot = emitted.find((e) => e.name === 'event.snapshot');
  assert.ok(snapshot, 'the held frame was not offered as the picture');
  assert.equal(snapshot.payload.eventId, 'e1');
  assert.equal(snapshot.payload.at, held.at);
  assert.equal(snapshot.payload.jpeg.toString(), 'the frame with them in it');
});

test('an event with no held frame at all offers no picture', async () => {
  const plugin = createFacePlugin();
  const emitted = [];

  plugin.host = {
    log: { debug() {}, info() {}, warn() {}, error() {} },
    config: { ffmpegPath: 'ffmpeg', cameras: [] },
    emit: (name, payload) => emitted.push({ name, payload }),
    getDevice: (id) =>
      id === 'cam1'
        ? { getStreams: async () => [{ name: 'main', url: 'rtsp://cam/main', record: true }] }
        : { detect: async () => [] },
  };
  plugin.warm = { nearest: () => undefined, nearestMany: () => [] };

  await plugin.examineLive({
    id: 'e2',
    cameraId: 'cam1',
    label: 'person',
    startedAt: 1_000_000,
  });

  assert.equal(
    emitted.filter((e) => e.name === 'event.snapshot').length,
    0,
    'something was offered as a picture when there was no frame to offer',
  );
});

/**
 * Somebody at the end of the drive has no face, whatever the crop says.
 *
 * The event that prompted this: a person three per cent of the frame wide,
 * about a dozen real pixels of head, blown up to a 640-wide crop. Both models
 * ran happily on the result and the embedding that came out — a confident
 * description of detail the upscale had invented — landed close enough to a
 * householder to be announced as him at 46%.
 *
 * Nothing downstream can catch that. By the time a face is 128 numbers it
 * looks exactly like a real one. The size of the person is the last moment
 * the mistake is visible, so it has to be caught here.
 */
test('a person too far away is not given a face', async () => {
  const plugin = createFacePlugin();
  const emitted = [];
  const said = [];
  const held = { at: 2_000_000 - 1_400, jpeg: Buffer.from('a frame with a distant figure') };

  plugin.host = {
    log: { debug: (line) => said.push(line), info() {}, warn() {}, error() {} },
    config: { ffmpegPath: 'ffmpeg', cameras: [] },
    emit: (name, payload) => emitted.push({ name, payload }),
    getDevice: (id) =>
      id === 'cam1'
        ? { getStreams: async () => [{ name: 'main', url: 'rtsp://cam/main', record: true }] }
        : { detect: async () => [] },
  };
  plugin.warm = { nearest: () => held, nearestMany: () => [], heldFor: () => 6 };

  await plugin.examineLive({
    id: 'far',
    cameraId: 'cam1',
    label: 'person',
    startedAt: 2_000_000,
    // The real box from the event, to the digit.
    box: { x: 0.42, y: 0.5, width: 0.03, height: 0.21 },
  });

  assert.ok(
    said.some((line) => line.includes('nobody to recognise on far') && line.includes('3.0%')),
    `the distant figure was not turned away: ${JSON.stringify(said)}`,
  );

  // But the frame is still the event's picture. Being too far away to name is
  // no reason to fall back to a still grabbed seconds later.
  const snapshot = emitted.find((e) => e.name === 'event.snapshot');
  assert.ok(snapshot, 'a distant person cost the event its picture');
  assert.equal(snapshot.payload.at, held.at);
});

test('a person close enough gets as far as the crop', async () => {
  const plugin = createFacePlugin();
  const said = [];

  plugin.host = {
    log: { debug: (line) => said.push(line), info() {}, warn() {}, error() {} },
    config: { ffmpegPath: 'ffmpeg', cameras: [] },
    emit() {},
    getDevice: (id) =>
      id === 'cam1'
        ? { getStreams: async () => [{ name: 'main', url: 'rtsp://cam/main', record: true }] }
        : { detect: async () => [] },
  };
  plugin.warm = {
    nearest: () => ({ at: 2_000_000, jpeg: Buffer.from('not a real jpeg') }),
    nearestMany: () => [],
    heldFor: () => 6,
  };

  await plugin.examineLive({
    id: 'near',
    cameraId: 'cam1',
    label: 'person',
    startedAt: 2_000_000,
    box: { x: 0.4, y: 0.3, width: 0.2, height: 0.6 },
  });

  assert.ok(
    !said.some((line) => line.includes('nobody to recognise')),
    'somebody a fifth of the frame wide was turned away',
  );
});

/**
 * Pictures and examples have to mean the same thing index by index.
 *
 * They did not. Pictures were a separate list of the four most recent, so a
 * face you could see was obviously the wrong person could not be removed —
 * nothing recorded which of the embeddings it came from, and the embedding is
 * what does the damage. One gallery held six examples and no pictures at all,
 * and the only repair on offer was to forget the man entirely.
 */
test('older people keep their pictures against the right examples', () => {
  // Diaz Xavier, as he was actually stored: named once, then learned from
  // twice more. The picture belongs to the example he was named from.
  const person = {
    id: 'p',
    name: 'Diaz Xavier',
    createdAt: 0,
    embeddings: [normalise([1, 0, 0, 0]), normalise([0.9, 0.1, 0, 0]), normalise([0.8, 0.2, 0, 0])],
    photos: ['/share/named-from-this.jpg'],
  };

  alignPhotos(person);

  assert.deepEqual(person.photos, ['/share/named-from-this.jpg', null, null]);
  assert.equal(person.photos.length, person.embeddings.length, 'one entry per example');
});

test('removing an example takes the numbers with the picture', () => {
  const person = {
    id: 'p',
    name: 'Aji',
    createdAt: 0,
    embeddings: [normalise([1, 0, 0, 0]), normalise([0, 1, 0, 0]), normalise([0, 0, 1, 0])],
    photos: ['/share/him.jpg', '/share/the-neighbour.jpg', null],
  };

  const gone = removeExample(person, 1);

  assert.equal(gone, '/share/the-neighbour.jpg', 'the caller is told which file to delete');
  assert.equal(person.embeddings.length, 2, 'the embedding went too');
  assert.deepEqual(person.photos, ['/share/him.jpg', null]);
  // The surviving examples are the ones that were not removed, in order.
  assert.deepEqual(person.embeddings[0], normalise([1, 0, 0, 0]));
  assert.deepEqual(person.embeddings[1], normalise([0, 0, 1, 0]));
});

test('an example with no picture can still be removed', () => {
  // The whole point. Aji's five self-taught examples had no pictures, and
  // those were exactly the ones that needed to go.
  const person = {
    id: 'p',
    name: 'Aji',
    createdAt: 0,
    embeddings: [normalise([1, 0, 0, 0]), normalise([0, 1, 0, 0])],
    photos: [],
  };

  assert.equal(removeExample(person, 1), null, 'no file to delete, and no error either');
  assert.equal(person.embeddings.length, 1);
});

test('removing an example that is not there changes nothing', () => {
  const person = {
    id: 'p',
    name: 'Sam',
    createdAt: 0,
    embeddings: [normalise([1, 0, 0, 0])],
    photos: ['/share/sam.jpg'],
  };

  assert.equal(removeExample(person, 4), null);
  assert.equal(removeExample(person, -1), null);
  assert.equal(person.embeddings.length, 1, 'a bad index must not shorten the gallery');
});

test('the log says how far from the event the frames it searched reached', () => {
  // Without this the line reads the same whether the camera has a long
  // keyframe interval or the reach is throwing candidates away, and telling
  // those two apart afterwards is the whole point of logging it.
  const at = 20_000;
  const frames = [16_000, 20_000, 4000].map((t) => ({ at: t, jpeg: Buffer.alloc(0) }));
  assert.equal(spanOf(frames, at), '(spanning -16s to +0s)');
});

test('the log does not claim a span when nothing was held', () => {
  assert.equal(spanOf([], 1000), '(nothing was held near it)');
});

/**
 * Zones, for a camera whose detections come from the camera.
 *
 * The polygons were already drawable and already stored; nothing consulted
 * them on this path, because the tracker that stamps zones onto a track is
 * part of a detector this installation does not run. These guard the
 * difference between "ignore the road" and "ignore everybody".
 */
const drive = {
  name: 'drive',
  // A box over the lower middle of the frame.
  polygon: [
    { x: 0.3, y: 0.5 },
    { x: 0.8, y: 0.5 },
    { x: 0.8, y: 1 },
    { x: 0.3, y: 1 },
  ],
};
/** Bottom-centre inside the drive, which is where a person meets the ground. */
const inDrive = { x: 0.5, y: 0.6, width: 0.1, height: 0.3 };
/** Over on the road, left of the polygon. */
const onRoad = { x: 0.02, y: 0.6, width: 0.05, height: 0.2 };

test('a person in the drive is worth looking at', () => {
  const verdict = zoneVerdict(inDrive, [drive], 'person');
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.zone, 'drive');
});

test('a person out on the road is not', () => {
  const verdict = zoneVerdict(onRoad, [drive], 'person');
  assert.equal(verdict.allowed, false);
  assert.match(verdict.why, /outside drive/);
});

test('a camera with no zones goes on watching everything', () => {
  // The failure that would be invisible: zones are optional, and a camera
  // without them must behave exactly as it did before they existed.
  assert.equal(zoneVerdict(onRoad, undefined, 'person').allowed, true);
  assert.equal(zoneVerdict(onRoad, [], 'person').allowed, true);
});

test('a zone that is only about cars does not mute people', () => {
  // Drawing one polygon to catch vehicles on the road must not stop every
  // face in the house being recognised, which is the quietest way this
  // could go wrong.
  const carsOnly = { ...drive, name: 'parking', labels: ['car'] };
  assert.equal(zoneVerdict(onRoad, [carsOnly], 'person').allowed, true);
});

test('a zone that names people does judge them', () => {
  const peopleToo = { ...drive, labels: ['person', 'car'] };
  assert.equal(zoneVerdict(onRoad, [peopleToo], 'person').allowed, false);
  assert.equal(zoneVerdict(inDrive, [peopleToo], 'person').allowed, true);
});

test('any one zone is enough', () => {
  const porch = {
    name: 'porch',
    polygon: [
      { x: 0, y: 0.5 },
      { x: 0.1, y: 0.5 },
      { x: 0.1, y: 1 },
      { x: 0, y: 1 },
    ],
  };
  assert.equal(zoneVerdict(onRoad, [drive, porch], 'person').allowed, true);
  assert.equal(zoneVerdict(onRoad, [drive, porch], 'person').zone, 'porch');
});

test("a zone's own minimum area still turns somebody away", () => {
  const strict = { ...drive, minArea: 0.05 };
  const small = { x: 0.5, y: 0.9, width: 0.05, height: 0.08 };
  const verdict = zoneVerdict(small, [strict], 'person');
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.zone, 'drive');
  assert.match(verdict.why, /under its 5.0%/);
});


/**
 * Alignment.
 *
 * The step SFace assumes has happened and Magpie was not doing. Tested
 * against transforms computed by hand, because a rotation that is a few
 * degrees out does not fail — it just makes everybody resemble everybody
 * else, slowly, in a gallery nobody is watching.
 */

/** Apply a known rotation, scale and shift to a point. */
function turn(point, degrees, scale, shift) {
  const r = (degrees * Math.PI) / 180;
  return {
    x: scale * (point.x * Math.cos(r) - point.y * Math.sin(r)) + shift.x,
    y: scale * (point.x * Math.sin(r) + point.y * Math.cos(r)) + shift.y,
  };
}

const SQUARE = [
  { x: 0, y: 0 },
  { x: 10, y: 0 },
  { x: 10, y: 10 },
  { x: 0, y: 10 },
];

test('the transform recovers a rotation, a scale and a shift it was given', () => {
  const moved = SQUARE.map((p) => turn(p, 30, 2.5, { x: 7, y: -3 }));
  const found = similarityFrom(SQUARE, moved);

  assert.ok(found);
  assert.ok(Math.abs(scaleOf(found) - 2.5) < 1e-9, `scale was ${scaleOf(found)}`);
  assert.ok(Math.abs(rollOf(found) - 30) < 1e-9, `roll was ${rollOf(found)}`);
  assert.ok(Math.abs(found.tx - 7) < 1e-9);
  assert.ok(Math.abs(found.ty - -3) < 1e-9);
});

test('the transform never mirrors a face', () => {
  // The same square, flipped left for right. A full affine fit would match
  // this exactly with a negative determinant; a similarity cannot, and must
  // not pretend to.
  const mirrored = SQUARE.map((p) => ({ x: -p.x, y: p.y }));
  const found = similarityFrom(SQUARE, mirrored);

  assert.ok(found);
  // Best a rotation can do with a reflection is give up and shrink.
  assert.ok(scaleOf(found) < 1e-9, `scale was ${scaleOf(found)}`);
});

test('the transform refuses landmarks piled on one spot', () => {
  const heap = [
    { x: 4, y: 4 },
    { x: 4, y: 4 },
    { x: 4, y: 4 },
  ];
  assert.equal(similarityFrom(heap, heap), undefined);
});

/**
 * A black image with a bright dot at each landmark.
 *
 * Three pixels across, not one. The crop under test enlarges twofold, so it
 * samples the source every other pixel — a single-pixel dot can fall exactly
 * between two samples and vanish, which says nothing about whether the
 * transform was right.
 */
function imageWithDots(width, height, points) {
  const data = new Uint8Array(width * height * 3);
  for (const point of points) {
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const x = Math.round(point.x) + dx;
        const y = Math.round(point.y) + dy;
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        const at = (y * width + x) * 3;
        data[at] = 255;
        data[at + 1] = 255;
        data[at + 2] = 255;
      }
    }
  }
  return { data, width, height };
}

test('an aligned crop puts the landmarks where the template says', () => {
  // Landmarks that are the template itself, turned 20 degrees, doubled, and
  // pushed into the middle of a bigger picture. Aligning has to undo all of
  // that and land them back on the template.
  const placed = TEMPLATE_112.map((p) => turn(p, 20, 2, { x: 40, y: 30 }));
  const image = imageWithDots(400, 400, placed);

  const crop = alignedCrop(image, placed, 112);
  assert.ok(crop);

  const plane = 112 * 112;
  for (const [index, spot] of TEMPLATE_112.entries()) {
    // Bilinear spreads one source pixel over up to four, so look for the
    // brightest pixel within a couple of the expected spot rather than an
    // exact hit.
    let best = 0;
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        const x = Math.round(spot.x) + dx;
        const y = Math.round(spot.y) + dy;
        if (x < 0 || y < 0 || x >= 112 || y >= 112) continue;
        best = Math.max(best, crop[plane + y * 112 + x]);
      }
    }
    assert.ok(best > 20, `landmark ${index} did not land near ${spot.x},${spot.y} (best ${best})`);
  }
});

test('an aligned crop of a face outside the picture is black, not invented', () => {
  const away = TEMPLATE_112.map((p) => ({ x: p.x + 900, y: p.y + 900 }));
  const crop = alignedCrop({ data: new Uint8Array(100 * 100 * 3), width: 100, height: 100 }, away, 112);

  assert.ok(crop);
  assert.ok(crop.every((value) => value === 0));
});

const facingCamera = {
  x: 0,
  y: 0,
  width: 40,
  height: 40,
  score: 0.9,
  landmarks: [
    { x: 12, y: 15 },
    { x: 28, y: 15 },
    { x: 20, y: 23 },
    { x: 14, y: 31 },
    { x: 26, y: 31 },
  ],
};

test('a face looking at the camera has landmarks worth aligning to', () => {
  assert.equal(landmarksUsable(facingCamera), true);
});

test('a face turned almost fully away does not', () => {
  const side = {
    ...facingCamera,
    landmarks: facingCamera.landmarks.map((p, i) => (i === 1 ? { x: 14, y: 15 } : p)),
  };
  assert.equal(landmarksUsable(side), false);
});

test('landmarks with the mouth above the eyes are a bad detection, not a handstand', () => {
  const upsideDown = {
    ...facingCamera,
    landmarks: [
      { x: 12, y: 31 },
      { x: 28, y: 31 },
      { x: 20, y: 23 },
      { x: 14, y: 15 },
      { x: 26, y: 15 },
    ],
  };
  assert.equal(landmarksUsable(upsideDown), false);
});

/**
 * Exposure.
 *
 * Half of this is the stretch and half is the measurement. The measurement
 * is the part that matters most: a night-time `0 face(s)` has two opposite
 * causes and the log could not say which.
 */

/** An image whose every pixel sits at one grey level, plus optional extremes. */
function greyImage(level, { width = 64, height = 64, white = 0 } = {}) {
  const data = new Uint8Array(width * height * 3).fill(level);
  for (let i = 0; i < white; i += 1) {
    data[i * 3] = 255;
    data[i * 3 + 1] = 255;
    data[i * 3 + 2] = 255;
  }
  return { data, width, height };
}

/** An image spanning low to high evenly, row by row. */
function rampImage(low, high, { width = 64, height = 64 } = {}) {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const level = Math.round(low + ((high - low) * y) / (height - 1));
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 3;
      data[at] = level;
      data[at + 1] = level;
      data[at + 2] = level;
    }
  }
  return { data, width, height };
}

test('a face in shadow is measured as a narrow range low down', () => {
  const exposure = exposureOf(rampImage(8, 48));

  assert.ok(exposure.mean > 8 && exposure.mean < 48, `mean was ${exposure.mean}`);
  assert.ok(exposure.high - exposure.low < 60);
  assert.equal(exposure.clipped, 0);
});

test('a face the infrared has burnt out is measured as clipped', () => {
  const exposure = exposureOf(greyImage(200, { white: 64 * 20 }));

  assert.ok(exposure.clipped > 0.2, `clipped was ${exposure.clipped}`);
});

test('a shadowed picture is stretched to use the range', () => {
  const dim = rampImage(8, 48);
  const { image, applied } = stretch(dim, exposureOf(dim));

  assert.equal(applied, true);
  const after = exposureOf(image);
  assert.ok(after.high - after.low > 200, `range was ${after.low}-${after.high}`);
});

test('a picture already using the range is handed back untouched', () => {
  const bright = rampImage(0, 255);
  const { image, applied } = stretch(bright, exposureOf(bright));

  assert.equal(applied, false);
  assert.equal(image, bright);
});

test('a near-flat picture is left alone rather than turned into noise', () => {
  const flat = rampImage(30, 30 + MIN_RANGE - 4);
  const { applied } = stretch(flat, exposureOf(flat));

  assert.equal(applied, false);
});

test('the log line says which kind of night-time failure it was', () => {
  const burnt = exposureOf(greyImage(200, { white: 64 * 20 }));
  assert.match(describeLight(burnt, false), /burnt out/);

  const shadow = exposureOf(rampImage(8, 48));
  assert.doesNotMatch(describeLight(shadow, true), /burnt out/);
  assert.match(describeLight(shadow, true), /stretched/);
});

// ---------- zones decide vehicles too, from 3.7.0 ----------

test('a car in the drive is worth reading', () => {
  const verdict = zoneVerdict(inDrive, [drive], 'car');
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.zone, 'drive');
});

test('a car parked across the green is not read', () => {
  // Three car events on 1 January fired with nothing in the drive, and
  // each one cost two model runs per frame to conclude nothing.
  const verdict = zoneVerdict(onRoad, [drive], 'car');
  assert.equal(verdict.allowed, false);
  assert.match(verdict.why, /outside drive/);
});

test('the verdict on a car does not call it "they"', () => {
  // The log is the only place most of this is ever seen, and "they are
  // outside drive" about a Skoda reads like a different bug.
  const verdict = zoneVerdict(onRoad, [drive], 'car');
  assert.match(verdict.why, /^the car is outside/);
  assert.match(zoneVerdict(onRoad, [drive], 'person').why, /^they are outside/);
});

test('a camera with no zones still reads every plate', () => {
  // The same silent failure as for faces: drawing no polygon must not be
  // the thing that switches plate reading off.
  assert.equal(zoneVerdict(onRoad, undefined, 'car').allowed, true);
  assert.equal(zoneVerdict(onRoad, [], 'car').allowed, true);
});

test('a zone that is only about people does not mute cars', () => {
  const peopleOnly = { ...drive, name: 'doorstep', labels: ['person'] };
  assert.equal(zoneVerdict(onRoad, [peopleOnly], 'car').allowed, true);
});
