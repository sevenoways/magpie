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
  bestMatch,
  isUsefulExample,
  normalise,
  similarity,
} from '../plugins/recognise-faces/dist/people.js';
import {
  chooseSegment,
  cropFromStream,
  faceViewBox,
  headBox,
  LIVE_MARGIN,
  pickFullStream,
  SegmentIndex,
  widen,
} from '../plugins/recognise-faces/dist/frames.js';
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
 * Finding the frame a face is in.
 *
 * Magpie's snapshots are the detection frame — 640 pixels wide, however large
 * the camera's picture is — so on a 5120-wide stream a person ten metres away
 * arrives with a face four pixels across. A scan of 129 real snapshots found
 * nothing, correctly. The recording kept the whole frame, and these are the
 * two pieces of arithmetic that decide which frame gets looked at and which
 * part of it: pick the wrong segment and the answer is a confident name for
 * somebody who was there a minute earlier.
 */
test('the segment covering a moment is the newest closed one before it', () => {
  // 13:00:00, 13:00:20, 13:00:40, and 13:01:00 still open.
  const names = ['20261201-130000.mp4', '20261201-130020.mp4', '20261201-130040.mp4', '20261201-130100.mp4'];
  const at = (h, m, s) => new Date(2026, 11, 1, h, m, s).getTime();

  assert.deepEqual(chooseSegment(names, at(13, 0, 25)), { name: '20261201-130020.mp4', offset: 5 });
  assert.deepEqual(chooseSegment(names, at(13, 0, 0)), { name: '20261201-130000.mp4', offset: 0 });

  // The newest file is the one ffmpeg still has open: an mp4 with no moov atom
  // cannot be read at all, so a moment inside it has no frame yet.
  assert.equal(chooseSegment(names, at(13, 1, 10)), undefined);

  // Before any footage, and no footage at all.
  assert.equal(chooseSegment(names, at(12, 59, 0)), undefined);
  assert.equal(chooseSegment([], at(13, 0, 25)), undefined);

  // Non-segments in the directory are ignored rather than parsed.
  assert.deepEqual(
    chooseSegment([...names, 'clip.mp4', 'notes.txt'], at(13, 0, 45)),
    { name: '20261201-130040.mp4', offset: 5 },
  );
});

test('a moment in a recording gap has no frame', () => {
  // Recording stopped after 13:00:20 and resumed an hour later. The moment
  // belongs to neither file, and seeking an hour into a twenty-second segment
  // would hand back its last frame — a different minute, possibly a different
  // person.
  const names = ['20261201-130000.mp4', '20261201-130020.mp4', '20261201-140000.mp4'];
  const gap = new Date(2026, 11, 1, 13, 30, 0).getTime();
  assert.equal(chooseSegment(names, gap), undefined);

  // Just inside the segment is still fine.
  const inside = new Date(2026, 11, 1, 13, 0, 25).getTime();
  assert.deepEqual(chooseSegment(names, inside), { name: '20261201-130020.mp4', offset: 5 });
});

test('a person box is widened before cropping, and stays inside the frame', () => {
  // A person's head is a small part at the top of their box, and a detector
  // trained on centred faces does badly with one at the very edge.
  const close = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);

  const middle = widen({ x: 0.4, y: 0.4, width: 0.2, height: 0.2 }, 0.5);
  close(middle.x, 0.3, 'x');
  close(middle.y, 0.3, 'y');
  close(middle.width, 0.4, 'width');
  close(middle.height, 0.4, 'height');

  // Against the top-left corner there is nothing outside the frame to take,
  // so the same amount of context is taken from inside it instead.
  const corner = widen({ x: 0, y: 0, width: 0.2, height: 0.2 }, 0.5);
  close(corner.x, 0, 'x');
  close(corner.y, 0, 'y');
  close(corner.width, 0.4, 'width');
  close(corner.height, 0.4, 'height');

  // And nothing may run off the far edge, which would make ffmpeg's crop
  // filter fail rather than clamp.
  const edge = widen({ x: 0.9, y: 0.9, width: 0.1, height: 0.1 }, 1);
  assert.ok(edge.x + edge.width <= 1 + 1e-9, `${edge.x} + ${edge.width}`);
  assert.ok(edge.y + edge.height <= 1 + 1e-9);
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
 * One listing for a scan, not one per event.
 *
 * The scan of stored events read the segment directory once for every event
 * it looked at. On the Pi that is a few hundred reads of a thirty-thousand
 * file directory over SMB, and a sorted array of thirty thousand objects
 * thrown away each time, while the same process records two cameras.
 */
test('the segment index answers many events from one directory read', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-index-'));
  try {
    const camDir = path.join(dir, 'cam1');
    await fsp.mkdir(camDir, { recursive: true });
    const names = ['20251101-100000.mp4', '20251101-100010.mp4', '20251101-100020.mp4'];
    for (const name of names) await fsp.writeFile(path.join(camDir, name), '');

    const index = await SegmentIndex.read(dir, 'cam1');
    assert.equal(index.size, 3);

    const at = Date.parse('2025-11-01T10:00:14');
    const hit = index.find(at);
    // The newest segment is the one ffmpeg still has open, so the moment
    // lands in the middle one, four seconds in.
    assert.equal(path.basename(hit.path), '20251101-100010.mp4');
    assert.equal(hit.offset, 4);

    // It agrees with the function it replaces, which is the point: this is
    // the same decision made once instead of once per event.
    assert.deepEqual(index.find(at), {
      path: path.join(camDir, chooseSegment(names, at).name),
      offset: chooseSegment(names, at).offset,
    });

    // A moment with no footage before it, and one in the open segment, are
    // both "no footage" rather than a wrong answer.
    assert.equal(index.find(Date.parse('2025-11-01T09:59:00')), undefined);
    assert.equal(index.find(Date.parse('2025-11-01T10:00:25')), undefined);

    // A camera that never recorded answers the same way rather than throwing.
    const empty = await SegmentIndex.read(dir, 'cam-that-never-ran');
    assert.equal(empty.size, 0);
    assert.equal(empty.find(at), undefined);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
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

test('the live crop is widened further than the recorded one', () => {
  // A live frame arrives a second or two after the detection that asked for
  // it, by which time the person has moved; the recording is the moment
  // itself. So the live margin is the larger of the two, and a head is still
  // a large enough part of the crop to clear MIN_FACE_FRACTION (0.12).
  assert.ok(LIVE_MARGIN > 0.35);
  const box = { x: 0.4, y: 0.4, width: 0.1, height: 0.2 };
  const wide = widen(box, LIVE_MARGIN);
  const headShareOfCrop = (0.25 * box.width * 1.7) / wide.width;
  assert.ok(headShareOfCrop > 0.12, `a head is ${headShareOfCrop.toFixed(2)} of the crop`);
});

/**
 * Squaring up the head end.
 *
 * Measured on the Pi: cropping the whole person gave the detector a 640x1414
 * picture, which it letterboxes into a 640x640 square — so 55% of what it
 * looked at was padding, and the head was scaled down along with the legs.
 * Every pass read "0 face(s)".
 */
test('the head crop is square in pixels, not in fractions of the frame', () => {
  // A standing person: a tenth of the frame wide, half of it tall.
  const person = { x: 0.4, y: 0.2, width: 0.1, height: 0.5 };
  const head = headBox(person, { frameAspect: 16 / 9 });

  // Square in pixels on a 5120x2880 frame.
  const wide = head.width * 5120;
  const tall = head.height * 2880;
  assert.ok(Math.abs(wide - tall) < 1, `${wide.toFixed(0)}x${tall.toFixed(0)} is not square`);

  // It is the head end, and it is centred on the person.
  assert.equal(head.y, person.y);
  assert.ok(head.height < person.height);
  assert.ok(Math.abs((head.x + head.width / 2) - (person.x + person.width / 2)) < 1e-9);

  // And it is a far better use of a 640x640 input than the body was: the
  // body's aspect wastes most of the square, the head's wastes none.
  const bodyWaste = 1 - Math.min(person.width * 5120, person.height * 2880) /
    Math.max(person.width * 5120, person.height * 2880);
  assert.ok(bodyWaste > 0.5, 'the whole-body crop wastes over half the input');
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

test('a squat person box still gives a square head crop', () => {
  // The bug that cost a release. A box wider than it is tall — someone close
  // to the camera, or caught half out of frame — used to keep its own width,
  // and the crop came out 640x426 with the head a sixth of it. On the camera
  // this was found on, four real faces were detected at 32 to 44 pixels wide
  // and every one of them was thrown out for being too small.
  const squat = { x: 0.2, y: 0.1, width: 0.5, height: 0.4 };
  const head = headBox(squat);
  const aspect = 16 / 9;
  assert.ok(
    Math.abs(head.width * aspect - head.height) < 1e-9,
    `${head.width} by ${head.height} is not square in pixels`,
  );
  assert.ok(head.width < squat.width, 'the head should be narrower than the body');
  // Still centred on the body, so the face is in the middle of the crop.
  assert.ok(
    Math.abs(head.x + head.width / 2 - (squat.x + squat.width / 2)) < 1e-9,
    'off centre',
  );
});

test('a head crop is square in pixels whatever shape the body box is', () => {
  const aspect = 16 / 9;
  for (const box of [
    { x: 0.1, y: 0.1, width: 0.05, height: 0.6 }, // far away, standing
    { x: 0.4, y: 0.0, width: 0.3, height: 0.9 }, // close, standing
    { x: 0.0, y: 0.5, width: 0.6, height: 0.2 }, // squat, against an edge
  ]) {
    const head = headBox(box);
    assert.ok(
      Math.abs(head.width * aspect - head.height) < 1e-9,
      `${JSON.stringify(box)} gave ${head.width} by ${head.height}`,
    );
  }
});
