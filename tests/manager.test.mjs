/**
 * Events reaching the store, whoever raised them.
 *
 * upsertEvent was called in exactly one place: the camera worker's own
 * handler. That was right while Magpie did its own detecting. 2.0.0 turned
 * that off and left the camera's AI as the only source of events — and that
 * is a plugin, which emits straight onto the bus and never goes near a
 * worker. So from 2.0.0 onward nothing was written down at all. Events fired,
 * Home Assistant was notified, and they vanished; the Events tab went on
 * showing the last day Magpie had detected for itself, frozen, with no
 * warning that it had stopped keeping records.
 *
 * It is a quiet enough failure that it is worth a test rather than care.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { CameraManager } from '../packages/core/dist/manager.js';
import { EventBus } from '../packages/core/dist/bus.js';
import { EventStore } from '../packages/core/dist/store.js';
import { DEFAULT_CONFIG } from '../packages/sdk/dist/config.js';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

const detection = (id, overrides = {}) => ({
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

async function running() {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-manager-'));
  const bus = new EventBus();
  const store = new EventStore(dir, quiet);
  const said = [];
  const log = { ...quiet, info: (line) => said.push(line) };
  const manager = new CameraManager({
    config: { ...DEFAULT_CONFIG, dataDir: dir, cameras: [] },
    configFile: path.join(dir, 'config.yaml'),
    bus,
    store,
    plugins: {},
    log,
  });
  await manager.startAll();
  return { bus, store, manager, dir, said };
}

test('an event a plugin puts on the bus is written down', async () => {
  const { bus, store, manager } = await running();

  bus.emit('event.new', detection('e1'));

  const [found] = store.queryEvents({});
  assert.equal(found?.id, 'e1');
  assert.equal(found?.label, 'person');
  await manager.stopAll();
});

test('a name recognised on it is written down too', async () => {
  const { bus, store, manager } = await running();

  bus.emit('event.new', detection('e1'));
  bus.emit('face.recognised', {
    cameraId: 'cam1',
    eventId: 'e1',
    personId: 'p1',
    name: 'Diaz Xavier',
    similarity: 0.61,
    at: Date.now(),
  });

  const [found] = store.queryEvents({});
  assert.equal(found?.personName, 'Diaz Xavier');
  assert.equal(found?.personScore, 0.61);
  await manager.stopAll();
});

test('the end of an event does not create a second row', async () => {
  const { bus, store, manager } = await running();

  bus.emit('event.new', detection('e1'));
  bus.emit('event.end', detection('e1', { state: 'end', endedAt: Date.now() }));

  assert.equal(store.queryEvents({}).length, 1);
  await manager.stopAll();
});

test('a plugin with a better frame gets to be the picture', async () => {
  const { bus, store, manager, dir } = await running();

  bus.emit('event.new', detection('e1'));
  bus.emit('event.snapshot', {
    eventId: 'e1',
    cameraId: 'cam1',
    jpeg: Buffer.from('a frame with the person still in it'),
    at: Date.now() - 5_200,
  });
  // The write is async; the emit only starts it.
  await new Promise((done) => setTimeout(done, 50));

  const [found] = store.queryEvents({});
  const file = path.join(dir, 'snapshots', 'cam1', 'e1.jpg');
  assert.equal(found?.snapshotPath, file);
  assert.equal(readFileSync(file, 'utf8'), 'a frame with the person still in it');
  await manager.stopAll();
});

/**
 * Where the picture came from is said out loud.
 *
 * 2.3.0 saved the wrong moment and 2.3.1 saved the right one only for events
 * a person could be placed in. Neither was visible from outside Magpie: the
 * Events tab showed a picture either way, and telling a held frame from a
 * live grab taken five seconds too late meant opening the image and reading
 * the clock the camera burns into the corner. Which in practice meant
 * someone had to walk past the door and then be asked whether they were in
 * the result. Twice in one evening.
 *
 * With the source in the log, any event at all checks the path, whoever
 * happens to walk past.
 */
test('the log says the picture is a held frame, and how early', async () => {
  const { bus, manager, said } = await running();

  const startedAt = Date.now();
  bus.emit('event.new', detection('e1', { startedAt }));
  bus.emit('event.snapshot', {
    eventId: 'e1',
    cameraId: 'cam1',
    jpeg: Buffer.from('a frame with the person still in it'),
    at: startedAt - 4_500,
  });
  await new Promise((done) => setTimeout(done, 50));

  assert.ok(
    said.includes('the picture for e1 is the held frame -4.5s from the event'),
    `nothing said where the picture came from: ${JSON.stringify(said)}`,
  );
  await manager.stopAll();
});
