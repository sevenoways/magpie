/**
 * More than one person on one event.
 *
 * A camera reports a detection, not a person: on 1 January 2027 a family of
 * three walked up the drive and the Reolink announced it once. Magpie cropped
 * the highest-scoring body, found no face, and stopped — so two of the three
 * were never looked at, and had any of them been recognised the name would
 * have been written over by the next.
 *
 * Two things had to change for that, and both are pinned here: finding
 * everybody in a frame rather than the clearest one of them, and keeping all
 * of their names on the event rather than the last one written.
 *
 * The forgetting path is tested hardest, because it is where a list silently
 * goes wrong: a name deleted from the gallery has to come off the events too,
 * and a list gave it somewhere new to hide.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { EventStore } from '../packages/core/dist/store.js';
import {
  allFor,
  bestFor,
  iou,
  mergeSightings,
} from '../plugins/recognise-faces/dist/locate.js';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

async function store() {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-people-'));
  return new EventStore(dir, quiet);
}

const event = (id, overrides = {}) => ({
  id,
  cameraId: 'cam1',
  state: 'new',
  startedAt: Date.now(),
  label: 'person',
  topScore: 0.9,
  zones: [],
  hasSnapshot: false,
  ...overrides,
});

const box = (x, y, width, height) => ({ x, y, width, height });
const at = (x, score) => ({ label: 'person', score, box: box(x, 0.5, 0.04, 0.3) });

// --- finding everybody -------------------------------------------------

test('allFor returns every person, not just the clearest', () => {
  const results = [at(0.1, 0.9), at(0.5, 0.6), at(0.8, 0.55)];
  assert.equal(bestFor(results, 'person', 0.5).box.x, 0.1);
  assert.deepEqual(
    allFor(results, 'person', 0.5).map((r) => r.box.x),
    [0.1, 0.5, 0.8],
  );
});

test('allFor is strongest first and still honours the floor', () => {
  const results = [at(0.5, 0.6), at(0.1, 0.9), at(0.8, 0.3)];
  const found = allFor(results, 'person', 0.5);
  assert.deepEqual(found.map((r) => r.score), [0.9, 0.6]);
});

test('allFor keeps to the label it was asked about', () => {
  const results = [at(0.1, 0.9), { label: 'car', score: 0.95, box: box(0.4, 0.4, 0.2, 0.2) }];
  assert.deepEqual(allFor(results, 'person', 0.5).length, 1);
});

test('a person on a seam is one person, not two', () => {
  // The same body found in two overlapping slices: nearly the same box twice.
  const left = { box: box(0.40, 0.5, 0.05, 0.3), score: 0.82 };
  const right = { box: box(0.41, 0.5, 0.05, 0.3), score: 0.77 };
  assert.ok(iou(left.box, right.box) >= 0.4, 'the two sightings should overlap');
  const merged = mergeSightings([left, right]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].score, 0.82, 'the better sighting of the two is kept');
});

test('people standing apart survive the merge', () => {
  const people = [
    { box: box(0.10, 0.5, 0.05, 0.3), score: 0.9 },
    { box: box(0.30, 0.5, 0.05, 0.3), score: 0.8 },
    { box: box(0.60, 0.5, 0.05, 0.3), score: 0.7 },
  ];
  assert.equal(mergeSightings(people).length, 3);
});

test('two people touching shoulders are still two people', () => {
  // Adjacent, slightly overlapping — a couple walking side by side. This is
  // the case the merge must NOT collapse, or half a family disappears.
  const a = { box: box(0.40, 0.5, 0.05, 0.3), score: 0.9 };
  const b = { box: box(0.44, 0.5, 0.05, 0.3), score: 0.8 };
  assert.ok(iou(a.box, b.box) < 0.4, 'shoulder overlap is well under the threshold');
  assert.equal(mergeSightings([a, b]).length, 2);
});

test('iou is zero for boxes that do not touch', () => {
  assert.equal(iou(box(0, 0, 0.1, 0.1), box(0.5, 0.5, 0.1, 0.1)), 0);
});

// --- keeping everybody's name -----------------------------------------

test('a second person does not overwrite the first', async () => {
  const db = await store();
  db.upsertEvent(event('a'));
  db.addPerson('a', 'Diaz', 0.71);
  db.addPerson('a', 'Chinchu Diaz', 0.83);

  const [stored] = db.queryEvents({});
  assert.deepEqual(
    stored.personNames.map((p) => p.name),
    ['Chinchu Diaz', 'Diaz'],
    'both are kept, best first',
  );
  assert.equal(stored.personName, 'Chinchu Diaz', 'the badge shows the best match');
  assert.equal(stored.personScore, 0.83);
});

test('the same person recognised twice is listed once', async () => {
  const db = await store();
  db.upsertEvent(event('a'));
  db.addPerson('a', 'Diaz', 0.64);
  db.addPerson('a', 'Diaz', 0.88);

  const [stored] = db.queryEvents({});
  assert.equal(stored.personNames.length, 1);
  assert.equal(stored.personNames[0].score, 0.88, 'the better of the two scores wins');
});

test('setPerson still works and still means one person', async () => {
  const db = await store();
  db.upsertEvent(event('a'));
  db.setPerson('a', 'Diaz', 0.9);
  const [stored] = db.queryEvents({});
  assert.equal(stored.personName, 'Diaz');
  assert.deepEqual(stored.personNames, [{ name: 'Diaz', score: 0.9 }]);
});

test('an event with nobody on it has an empty list, not a missing one', async () => {
  const db = await store();
  db.upsertEvent(event('a'));
  const [stored] = db.queryEvents({});
  assert.deepEqual(stored.personNames, []);
});

// --- forgetting ---------------------------------------------------------

test('forgetting somebody takes them off an event they shared', async () => {
  const db = await store();
  db.upsertEvent(event('a'));
  db.addPerson('a', 'Diaz', 0.71);
  db.addPerson('a', 'Chinchu Diaz', 0.83);

  db.clearPerson('Chinchu Diaz');

  const [stored] = db.queryEvents({});
  assert.deepEqual(stored.personNames.map((p) => p.name), ['Diaz'], 'the other one stays');
  assert.equal(stored.personName, 'Diaz', 'and is promoted to the badge');
});

test('forgetting the only person on an event clears it entirely', async () => {
  const db = await store();
  db.upsertEvent(event('a'));
  db.addPerson('a', 'Diaz', 0.71);

  db.clearPerson('Diaz');

  const [stored] = db.queryEvents({});
  assert.deepEqual(stored.personNames, []);
  assert.equal(stored.personName, undefined);
});

test('a forgotten person cannot hide in the list behind a different badge', async () => {
  // The regression this guards: clearPerson only ever saw person_name, so a
  // name that was second-best survived the delete and went on being returned.
  const db = await store();
  db.upsertEvent(event('a'));
  db.addPerson('a', 'Diaz', 0.9);
  db.addPerson('a', 'Chinchu Diaz', 0.5);

  db.clearPerson('Chinchu Diaz');

  const [stored] = db.queryEvents({});
  assert.ok(
    !stored.personNames.some((p) => p.name === 'Chinchu Diaz'),
    'the forgotten name is gone from the list as well as the badge',
  );
});

test('keepOnlyPeople prunes the list as well as the badge', async () => {
  const db = await store();
  db.upsertEvent(event('a'));
  db.addPerson('a', 'Diaz', 0.9);
  db.addPerson('a', 'Chinchu Diaz', 0.5);
  db.upsertEvent(event('b'));
  db.addPerson('b', 'Someone Deleted', 0.8);

  db.keepOnlyPeople(['Diaz']);

  const events = Object.fromEntries(db.queryEvents({}).map((e) => [e.id, e]));
  assert.deepEqual(events.a.personNames.map((p) => p.name), ['Diaz']);
  assert.deepEqual(events.b.personNames, []);
  assert.equal(events.b.personName, undefined);
});

test('an empty gallery clears everybody, list included', async () => {
  const db = await store();
  db.upsertEvent(event('a'));
  db.addPerson('a', 'Diaz', 0.9);
  db.addPerson('a', 'Chinchu Diaz', 0.5);

  db.keepOnlyPeople([]);

  const [stored] = db.queryEvents({});
  assert.equal(stored.personName, undefined);
  assert.deepEqual(stored.personNames, []);
});
