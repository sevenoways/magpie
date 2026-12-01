/**
 * Deleting events from the store.
 *
 * Deletion is the one operation on the event store with no undo, and the one
 * the UI now offers as a button, so what it removes and what it leaves alone
 * are worth pinning down. Retention is tested here too: it used to hand back
 * bare ids, and its caller could not work out from an id which camera's
 * directory held the snapshot — so none of them were ever deleted.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { EventStore } from '../packages/core/dist/store.js';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

async function store() {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-store-'));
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
  hasClip: false,
  hasSnapshot: false,
  ...overrides,
});

test('deleting an event hands back what was deleted, once', async () => {
  const db = await store();
  db.upsertEvent(event('a'));
  db.upsertEvent(event('b'));
  db.setSnapshotPath('a', '/data/snapshots/cam1/a.jpg');
  db.setClipPath('a', '/data/clips/cam1/a.mp4');

  const deleted = db.deleteEvent('a');
  // The paths come back, because the caller is what removes the files and it
  // has no other way of knowing where they are.
  assert.equal(deleted.id, 'a');
  assert.equal(deleted.snapshotPath, '/data/snapshots/cam1/a.jpg');
  assert.equal(deleted.clipPath, '/data/clips/cam1/a.mp4');

  assert.equal(db.getEvent('a'), undefined);
  // And only that one.
  assert.equal(db.getEvent('b')?.id, 'b');

  // A second delete is not an error, but it is not a second deletion either.
  assert.equal(db.deleteEvent('a'), undefined);
  assert.equal(db.deleteEvent('never-existed'), undefined);

  db.close();
});

test('retention reports whole events, not just their ids', async () => {
  const db = await store();
  const day = 86_400_000;
  db.upsertEvent(event('old', { startedAt: Date.now() - 40 * day, cameraId: 'cam2' }));
  db.upsertEvent(event('recent'));
  db.setSnapshotPath('old', '/data/snapshots/cam2/old.jpg');

  const expired = db.pruneEvents(30);
  assert.equal(expired.length, 1);
  // The camera id is the part that was missing: a snapshot lives under its
  // camera's directory, and an id alone does not say which one.
  assert.equal(expired[0].id, 'old');
  assert.equal(expired[0].cameraId, 'cam2');
  assert.equal(expired[0].snapshotPath, '/data/snapshots/cam2/old.jpg');

  assert.equal(db.getEvent('old'), undefined);
  assert.equal(db.getEvent('recent')?.id, 'recent');

  db.close();
});
