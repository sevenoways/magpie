import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  PlateGallery,
  withSighting,
  tidyName,
} from '../plugins/recognise-faces/dist/plateGallery.js';
import { EventStore } from '../packages/core/dist/store.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

async function store() {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-plates-'));
  return new EventStore(dir, quiet);
}

async function gallery() {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-gallery-'));
  const g = new PlateGallery(PlateGallery.fileIn(dir));
  await g.load();
  return g;
}

test('a plate seen twice is counted once, not listed twice', () => {
  let plates = withSighting([], { text: '12D12345', score: 0.6, at: 100 });
  plates = withSighting(plates, { text: '12D12345', score: 0.8, at: 200 });
  assert.equal(plates.length, 1);
  assert.equal(plates[0].count, 2);
  assert.equal(plates[0].lastSeen, 200);
  assert.equal(plates[0].firstSeen, 100);
  // The best reading is kept, not the latest: a clear read should not be
  // forgotten because a blurry one followed it.
  assert.equal(plates[0].bestScore, 0.8);
});

test('a named plate is never evicted by traffic', () => {
  // The failure mode of treating both the same: a road-facing camera sees a
  // few hundred strangers and quietly forgets the name you typed in.
  let plates = [{ text: 'MINE1', name: 'Our car', firstSeen: 1, lastSeen: 1, count: 1, bestScore: 0.9 }];
  for (let i = 0; i < 30; i += 1) {
    plates = withSighting(plates, { text: `PASS${i}`, score: 0.6, at: 1000 + i }, 10);
  }
  assert.equal(plates.length, 10);
  const mine = plates.find((p) => p.text === 'MINE1');
  assert.ok(mine, 'the named plate survived 30 strangers and a cap of 10');
  assert.equal(mine.name, 'Our car');
});

test('the unnamed plates kept are the most recent ones', () => {
  let plates = [];
  for (let i = 0; i < 12; i += 1) {
    plates = withSighting(plates, { text: `P${i}`, score: 0.6, at: 1000 + i }, 5);
  }
  assert.equal(plates.length, 5);
  assert.equal(plates.some((p) => p.text === 'P11'), true, 'newest kept');
  assert.equal(plates.some((p) => p.text === 'P0'), false, 'oldest dropped');
});

test('a name is tidied, and a blank one is refused', () => {
  assert.equal(tidyName('  Our   car '), 'Our car');
  assert.equal(tidyName(''), undefined);
  assert.equal(tidyName('   '), undefined);
  assert.equal(tidyName('x'.repeat(65)), undefined);
  assert.equal(tidyName('x'.repeat(64)), 'x'.repeat(64));
});

test('a name survives a reload, which is the whole reason for the file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-gallery-'));
  const file = PlateGallery.fileIn(dir);
  const first = new PlateGallery(file);
  await first.load();
  await first.seen('12D12345', 0.8, 1000);
  await first.setName('12D12345', 'Our car');

  const second = new PlateGallery(file);
  await second.load();
  assert.equal(second.nameFor('12D12345'), 'Our car');
});

test('seeing a named plate again reports its name', async () => {
  const g = await gallery();
  await g.seen('12D12345', 0.8, 1000);
  await g.setName('12D12345', 'Our car');
  assert.equal(await g.seen('12D12345', 0.9, 2000), 'Our car');
  assert.equal(await g.seen('99XX9999', 0.9, 2000), undefined);
});

test('a name can be withdrawn, and a plate forgotten entirely', async () => {
  const g = await gallery();
  await g.seen('12D12345', 0.8, 1000);
  await g.setName('12D12345', 'Our car');
  await g.setName('12D12345', undefined);
  assert.equal(g.nameFor('12D12345'), undefined);
  assert.equal(g.all.length, 1, 'withdrawing a name keeps the sighting');

  assert.equal(await g.forget('12D12345'), true);
  assert.equal(g.all.length, 0);
  assert.equal(await g.forget('12D12345'), false, 'forgetting twice is not an error');
});

test('naming a plate that was never seen is refused', async () => {
  const g = await gallery();
  assert.equal(await g.setName('NEVER1', 'Ghost'), false);
});

test('a plate is stored on its event and comes back with it', async () => {
  const s = await store();
  s.upsertEvent({ id: 'e1', cameraId: 'ch1', label: 'car', topScore: 0.9, startedAt: 1000, zones: [] });
  s.setPlate('e1', '12D12345', 0.72, undefined);
  const [event] = s.queryEvents({ limit: 10 });
  assert.equal(event.plateText, '12D12345');
  assert.ok(Math.abs(event.plateScore - 0.72) < 1e-6);
  assert.equal(event.plateName, undefined);
});

test('naming a plate relabels the arrivals that already happened', async () => {
  // The point of naming 12D12345 is to learn that every one of those past
  // arrivals was your own car. A name that only applied going forward would
  // leave the history saying nothing.
  const s = await store();
  for (const id of ['e1', 'e2', 'e3']) {
    s.upsertEvent({ id, cameraId: 'ch1', label: 'car', topScore: 0.9, startedAt: 1000, zones: [] });
    s.setPlate(id, '12D12345', 0.7, undefined);
  }
  s.upsertEvent({ id: 'other', cameraId: 'ch1', label: 'car', topScore: 0.9, startedAt: 1000, zones: [] });
  s.setPlate('other', '99XX9999', 0.7, undefined);

  assert.equal(s.renamePlate('12D12345', 'Our car'), 3);
  const events = s.queryEvents({ limit: 10 });
  assert.equal(events.filter((e) => e.plateName === 'Our car').length, 3);
  assert.equal(events.find((e) => e.plateText === '99XX9999').plateName, undefined);
});

test('forgetting a plate withdraws the name from history too', async () => {
  const s = await store();
  s.upsertEvent({ id: 'e1', cameraId: 'ch1', label: 'car', topScore: 0.9, startedAt: 1000, zones: [] });
  s.setPlate('e1', '12D12345', 0.7, 'Our car');
  assert.equal(s.renamePlate('12D12345', undefined), 1);
  assert.equal(s.queryEvents({ limit: 10 })[0].plateName, undefined);
  // The reading itself stays: a car did arrive, and withdrawing the claim
  // about whose it was does not unmake the arrival.
  assert.equal(s.queryEvents({ limit: 10 })[0].plateText, '12D12345');
});

test('the tally groups sightings and counts them', async () => {
  const s = await store();
  for (const [i, id] of ['a', 'b', 'c'].entries()) {
    s.upsertEvent({ id, cameraId: 'ch1', label: 'car', topScore: 0.9, startedAt: 1000 + i, zones: [] });
    s.setPlate(id, '12D12345', 0.5 + i * 0.1, undefined);
  }
  const tally = s.plateTally();
  assert.equal(tally.length, 1);
  assert.equal(tally[0].count, 3);
  assert.ok(Math.abs(tally[0].bestScore - 0.7) < 1e-6, 'the best reading, not the last');
  assert.equal(tally[0].lastSeen, 1002);
});

test('a database written before the plate columns existed gains them', async () => {
  // The real risk, and the one a fresh-database test cannot see. 3.0.0
  // shipped a config bug of exactly this shape: the new thing worked on a
  // clean install and broke on the only install that mattered. Here the
  // table is created the way 2.2.0 created it, with no plate columns, and
  // then handed to the current store.
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-old-'));
  const file = path.join(dir, 'magpie.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE events (
      id            TEXT PRIMARY KEY,
      camera_id     TEXT NOT NULL,
      label         TEXT NOT NULL,
      top_score     REAL NOT NULL,
      started_at    INTEGER NOT NULL,
      ended_at      INTEGER,
      zones         TEXT NOT NULL DEFAULT '[]',
      box           TEXT,
      snapshot_path TEXT,
      person_name   TEXT,
      person_score  REAL
    );
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO events (id, camera_id, label, top_score, started_at, zones)
      VALUES ('old1', 'ch1', 'car', 0.9, 1000, '[]');
  `);
  old.close();

  const s = new EventStore(dir, quiet);
  // The event that predates the columns still reads, with no plate.
  const [before] = s.queryEvents({ limit: 10 });
  assert.equal(before.id, 'old1');
  assert.equal(before.plateText, undefined);

  // And the new columns actually work on it, rather than throwing.
  s.setPlate('old1', '12D12345', 0.8, undefined);
  assert.equal(s.queryEvents({ limit: 10 })[0].plateText, '12D12345');
  assert.equal(s.renamePlate('12D12345', 'Our car'), 1);
  assert.equal(s.queryEvents({ limit: 10 })[0].plateName, 'Our car');
  assert.equal(s.plateTally()[0].count, 1);
});
