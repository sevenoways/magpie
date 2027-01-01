import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadConfig, saveCameraName } from '../packages/core/dist/config.js';
import { DEFAULT_CONFIG } from '../packages/sdk/dist/config.js';

async function configFrom(yaml) {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-config-'));
  const file = path.join(dir, 'config.yaml');
  await writeFile(file, yaml, 'utf8');
  const loaded = await loadConfig(file);
  return loaded.config ?? loaded;
}

// 3.0.0 shipped with record spread wholesale rather than merged per key, so
// a config file written before a field existed wiped that field out. The
// field was minFreeGb, the floor that stops recording filling the disk, and
// an undefined floor stopped recording on a disk with 536 GB free.
//
// The config in this test is the real one that did it.

test('an old record block keeps the fields it predates', async () => {
  const config = await configFrom(`
record:
  enabled: true
  retainDays: 3
  retainEventDays: 30
  segmentSeconds: 10
  preCapture: 5
  postCapture: 5
cameras: []
`);
  // What the file said is honoured.
  assert.equal(config.record.enabled, true);
  assert.equal(config.record.retainDays, 3);
  // What the file could not have known about is still there.
  assert.equal(typeof config.record.minFreeGb, 'number');
  assert.equal(config.record.minFreeGb, DEFAULT_CONFIG.record.minFreeGb);
});

test('every block of the config survives a file that omits its newer fields', async () => {
  // The same trap for every block spread wholesale, which is why this asks
  // about all of them rather than only the one that broke.
  const config = await configFrom('motion:\n  threshold: 0.5\ndetect:\n  enabled: true\ncameras: []\n');
  for (const block of ['motion', 'detect', 'events', 'record']) {
    for (const key of Object.keys(DEFAULT_CONFIG[block])) {
      assert.notEqual(config[block][key], undefined, `${block}.${key} went missing`);
    }
  }
});

test('a config with no record block at all gets the defaults', async () => {
  const config = await configFrom('cameras: []\n');
  assert.deepEqual(config.record, DEFAULT_CONFIG.record);
  // And recording stays off, which is the default that matters.
  assert.equal(config.record.enabled, false);
});

// Renaming. The id must survive it: it is the snapshot folder, the MQTT
// topic and the key on every stored event, so a rename that touched it
// would orphan all three.

test('renaming changes the name and leaves the id alone', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-rename-'));
  const file = path.join(dir, 'config.yaml');
  await writeFile(file, 'cameras:\n  - id: rln8-410-ch1\n    name: RLN8-410 channel 1\n    options:\n      main: rtsp://h/Preview_01_main\n', 'utf8');

  const saved = await saveCameraName(file, 'rln8-410-ch1', 'Front door');
  assert.equal(saved.file, file);

  const again = await loadConfig(file);
  const config = again.config ?? again;
  assert.equal(config.cameras[0].name, 'Front door');
  assert.equal(config.cameras[0].id, 'rln8-410-ch1');
  // And nothing else about the camera was disturbed.
  assert.equal(config.cameras[0].options.main, 'rtsp://h/Preview_01_main');
});

test('a name is trimmed, and an empty one is refused', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-rename-'));
  const file = path.join(dir, 'config.yaml');
  await writeFile(file, 'cameras:\n  - id: cam\n    name: Old\n', 'utf8');

  await saveCameraName(file, 'cam', '  Back garden  ');
  const loaded = await loadConfig(file);
  assert.equal((loaded.config ?? loaded).cameras[0].name, 'Back garden');

  // Whitespace only is empty. A camera with a blank label is a row nobody
  // can identify in a list of rows.
  await assert.rejects(() => saveCameraName(file, 'cam', '   '), /cannot be empty/);
});

test('renaming a camera that is not there says so', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-rename-'));
  const file = path.join(dir, 'config.yaml');
  await writeFile(file, 'cameras:\n  - id: cam\n', 'utf8');
  await assert.rejects(() => saveCameraName(file, 'nope', 'Whatever'), /not declared/);
});
