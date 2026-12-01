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
