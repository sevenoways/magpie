import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { EventStore } from '../packages/core/dist/store.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

async function store() {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-zones-'));
  return new EventStore(dir, quiet);
}

function add(s, id, cameraId, zones) {
  s.upsertEvent({ id, cameraId, label: 'person', topScore: 0.9, startedAt: 1000, zones });
}

test('renaming a zone moves the events that were in it', () => {
  // Without this the Events tab filters on "driveway" and finds nothing,
  // while every row still says "drive".
  const s = store();
  return s.then((db) => {
    add(db, 'e1', 'ch1', ['drive']);
    add(db, 'e2', 'ch1', ['drive']);
    add(db, 'e3', 'ch1', []);
    assert.equal(db.renameZone('ch1', 'drive', 'driveway'), 2);
    const events = db.queryEvents({ limit: 10 });
    assert.equal(events.filter((e) => e.zones.includes('driveway')).length, 2);
    assert.equal(events.filter((e) => e.zones.includes('drive')).length, 0);
  });
});

test('an event in several zones keeps the others', async () => {
  const db = await store();
  add(db, 'e1', 'ch1', ['drive', 'path', 'gate']);
  assert.equal(db.renameZone('ch1', 'drive', 'driveway'), 1);
  const [event] = db.queryEvents({ limit: 10 });
  assert.deepEqual(event.zones.sort(), ['driveway', 'gate', 'path']);
});

test('renaming onto a zone the event is already in does not list it twice', async () => {
  // Merging "drive" into "driveway" on an event that was in both.
  const db = await store();
  add(db, 'e1', 'ch1', ['drive', 'driveway']);
  db.renameZone('ch1', 'drive', 'driveway');
  const [event] = db.queryEvents({ limit: 10 });
  assert.deepEqual(event.zones, ['driveway']);
});

test('the other camera keeps its own zone of the same name', async () => {
  // Two cameras may each have a "drive" and they are different places.
  const db = await store();
  add(db, 'e1', 'ch1', ['drive']);
  add(db, 'e2', 'ch2', ['drive']);
  assert.equal(db.renameZone('ch1', 'drive', 'driveway'), 1);
  const events = db.queryEvents({ limit: 10 });
  assert.equal(events.find((e) => e.id === 'ch2' || e.cameraId === 'ch2').zones[0], 'drive');
});

test('a zone nothing was ever in renames nothing, without complaint', async () => {
  const db = await store();
  add(db, 'e1', 'ch1', ['drive']);
  assert.equal(db.renameZone('ch1', 'never-used', 'whatever'), 0);
  assert.deepEqual(db.queryEvents({ limit: 10 })[0].zones, ['drive']);
});

test('a zone name that is a substring of another is not caught by it', async () => {
  // The query prefilters with LIKE '%"drive"%', and the exact check behind
  // it is what stops "drive" renaming the events in "drive-gate".
  const db = await store();
  add(db, 'e1', 'ch1', ['drive-gate']);
  add(db, 'e2', 'ch1', ['drive']);
  assert.equal(db.renameZone('ch1', 'drive', 'driveway'), 1);
  const events = db.queryEvents({ limit: 10 });
  assert.equal(events.find((e) => e.id === 'e1').zones[0], 'drive-gate');
  assert.equal(events.find((e) => e.id === 'e2').zones[0], 'driveway');
});
