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
  hasSnapshot: false,
  ...overrides,
});

test('deleting an event hands back what was deleted, once', async () => {
  const db = await store();
  db.upsertEvent(event('a'));
  db.upsertEvent(event('b'));
  db.setSnapshotPath('a', '/data/snapshots/cam1/a.jpg');

  const deleted = db.deleteEvent('a');
  // The path comes back, because the caller is what removes the file and it
  // has no other way of knowing where it is.
  assert.equal(deleted.id, 'a');
  assert.equal(deleted.snapshotPath, '/data/snapshots/cam1/a.jpg');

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

/**
 * The name on the event.
 *
 * A recognition arrives a second or two after the event it belongs to, from
 * a plugin that cannot reach the store, so it is written separately. Before
 * 2.2.0 it was not written at all: the name reached a log line and stopped
 * there, which is why Home Assistant could be told somebody was at the door
 * but never who.
 */
test('a recognised name is kept on the event and comes back with it', async () => {
  const db = await store();
  db.upsertEvent(event('e1'));

  db.setPerson('e1', 'Diaz Xavier', 0.6);

  const [found] = db.queryEvents({});
  assert.equal(found.personName, 'Diaz Xavier');
  assert.equal(found.personScore, 0.6);
});

test('an event nobody was recognised on carries no name', async () => {
  const db = await store();
  db.upsertEvent(event('e1'));

  const [found] = db.queryEvents({});
  assert.equal(found.personName, undefined);
  assert.equal(found.personScore, undefined);
});

test('a later update does not wipe the name off an event', async () => {
  const db = await store();
  db.upsertEvent(event('e1'));
  db.setPerson('e1', 'Diaz Xavier', 0.6);

  // The tracker goes on writing the row while the person is still in shot.
  db.upsertEvent(event('e1', { state: 'end', endedAt: Date.now() }));

  const [found] = db.queryEvents({});
  assert.equal(found.personName, 'Diaz Xavier');
});

/**
 * Forgetting somebody has to reach the events too.
 *
 * Aji was forgotten on the People tab and went on being named on the Events
 * tab, on the very sighting of a stranger that had made him worth forgetting.
 * The gallery no longer believed it; the screen went on asserting it.
 */
test('forgetting a person takes their name off the events', async () => {
  const db = await store();
  db.upsertEvent(event('e1'));
  db.upsertEvent(event('e2'));
  db.upsertEvent(event('e3'));
  db.setPerson('e1', 'Aji', 0.46);
  db.setPerson('e2', 'Aji', 0.52);
  db.setPerson('e3', 'Diaz Xavier', 0.61);

  assert.equal(db.clearPerson('Aji'), 2, 'both of his events, and only his');

  const byId = Object.fromEntries(db.queryEvents({}).map((e) => [e.id, e]));
  assert.equal(byId.e1.personName, undefined);
  assert.equal(byId.e1.personScore, undefined, 'the score goes with the name');
  assert.equal(byId.e2.personName, undefined);
  assert.equal(byId.e3.personName, 'Diaz Xavier', 'somebody else kept theirs');

  // The events themselves stay. Somebody did walk past the door; it is only
  // the claim about who they were that has been withdrawn.
  assert.equal(db.queryEvents({}).length, 3);
});

test('a name nobody knows any more is cleaned up on start', async () => {
  // The repair for people forgotten before any of this existed, or removed
  // by editing the file by hand. The gallery says who it holds and anyone
  // else named on an event is a claim nothing stands behind.
  const db = await store();
  db.upsertEvent(event('e1'));
  db.upsertEvent(event('e2'));
  db.setPerson('e1', 'Aji', 0.46);
  db.setPerson('e2', 'Diaz Xavier', 0.61);

  assert.equal(db.keepOnlyPeople(['Diaz Xavier']), 1);

  const byId = Object.fromEntries(db.queryEvents({}).map((e) => [e.id, e]));
  assert.equal(byId.e1.personName, undefined);
  assert.equal(byId.e2.personName, 'Diaz Xavier');

  // Idempotent: a restart must not keep reporting work it is not doing.
  assert.equal(db.keepOnlyPeople(['Diaz Xavier']), 0);
});

test('an empty gallery clears every name', async () => {
  // Correct, and the reason the caller must never call this merely because
  // it failed to read its own file.
  const db = await store();
  db.upsertEvent(event('e1'));
  db.setPerson('e1', 'Aji', 0.46);

  assert.equal(db.keepOnlyPeople([]), 1);
  assert.equal(db.queryEvents({})[0].personName, undefined);
});
