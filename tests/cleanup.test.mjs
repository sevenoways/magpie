/**
 * The rules that stop Magpie deleting the wrong thing.
 *
 * This is the only code in the project that removes a directory it was asked
 * about rather than one it is pruning by age, and it runs in a service that
 * mounts /media and /share read-write. The failure mode is somebody's footage,
 * so the refusals are tested harder than the success.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  assessCleanup,
  findStrandedDataDirs,
  inspectDataDir,
  isInsideDir,
  removeDataDir,
} from '../packages/core/dist/cleanup.js';

const inUse = ['/share/Synology_NAS/magpie', '/data'];

test('a previous data directory is allowed', () => {
  const verdict = assessCleanup({ target: '/media/magpie', inUse });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.target, '/media/magpie');
  // A trailing slash is the same directory.
  assert.equal(assessCleanup({ target: '/media/magpie/', inUse }).ok, true);
});

test('the directory in use is never a target', () => {
  for (const target of ['/share/Synology_NAS/magpie', '/share/Synology_NAS/magpie/', '/data']) {
    const verdict = assessCleanup({ target, inUse });
    assert.equal(verdict.ok, false, `${target} must be refused`);
    assert.match(verdict.reason, /in use|system or mount/);
  }
});

test('a directory containing or contained by one in use is refused', () => {
  // Deleting the parent takes the live directory with it.
  const parent = assessCleanup({ target: '/share/Synology_NAS', inUse });
  assert.equal(parent.ok, false);
  assert.match(parent.reason, /overlaps|in use/);

  // And so does deleting a subdirectory of it.
  const child = assessCleanup({ target: '/share/Synology_NAS/magpie/recordings', inUse });
  assert.equal(child.ok, false);
  assert.match(child.reason, /overlaps|in use/);
});

test('mount points and system directories are refused whatever they hold', () => {
  for (const target of ['/', '/media', '/share', '/config', '/data', '/addon_config', '/etc', '/usr']) {
    const verdict = assessCleanup({ target, inUse });
    assert.equal(verdict.ok, false, `${target} must be refused`);
  }
  // And anything one level from the root, named or not.
  assert.equal(assessCleanup({ target: '/magpie', inUse }).ok, false);
  assert.equal(assessCleanup({ target: 'media/magpie', inUse }).ok, false, 'relative paths too');
});

test('path tricks do not get past the in-use check', () => {
  // Normalisation happens before comparison, so dot segments cannot be used
  // to describe the live directory in a way that looks different.
  const sneaky = assessCleanup({ target: '/share/Synology_NAS/other/../magpie', inUse });
  assert.equal(sneaky.ok, false);
  assert.match(sneaky.reason, /in use/);
});

test('only Magpie\'s own entries are removed, and only if nothing else is there', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-old-'));
  await mkdir(path.join(dir, 'recordings', 'cam1'), { recursive: true });
  await mkdir(path.join(dir, 'clips'), { recursive: true });
  await writeFile(path.join(dir, 'recordings', 'cam1', 'a.mp4'), Buffer.alloc(2048));
  await writeFile(path.join(dir, 'magpie.db'), Buffer.alloc(1024));

  const before = await inspectDataDir(dir);
  assert.equal(before.exists, true);
  assert.deepEqual(before.entries.sort(), ['clips', 'magpie.db', 'recordings']);
  assert.deepEqual(before.unexpected, []);
  assert.equal(before.bytes, 3072, 'size is walked, not guessed from the directory entry');

  const result = await removeDataDir(dir);
  assert.deepEqual(result.removed.sort(), ['clips', 'magpie.db', 'recordings']);
  assert.equal(result.bytes, 3072);
  await assert.rejects(() => readdir(dir), /ENOENT/, 'the empty directory goes too');
});

test('a directory holding anything else is left completely alone', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-mixed-'));
  await mkdir(path.join(dir, 'recordings'), { recursive: true });
  await writeFile(path.join(dir, 'holiday-photos.zip'), Buffer.alloc(16));

  await assert.rejects(() => removeDataDir(dir), /did not create/);

  // Nothing was deleted on the way to refusing — not even the parts that were
  // Magpie's. Half a cleanup is worse than none.
  const left = await readdir(dir);
  assert.deepEqual(left.sort(), ['holiday-photos.zip', 'recordings']);
});

test('a directory that is not a data directory is refused', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-empty-'));
  await assert.rejects(() => removeDataDir(dir), /does not look like/);
  await assert.rejects(() => removeDataDir(path.join(dir, 'nope')), /does not exist/);
});

test('inspecting something that is not there says so rather than throwing', async () => {
  const report = await inspectDataDir('/nowhere/at/all');
  assert.deepEqual(report, {
    path: '/nowhere/at/all',
    exists: false,
    entries: [],
    unexpected: [],
    bytes: 0,
  });
});

test('Windows paths are absolute too', () => {
  // Magpie's add-on runs on Linux, but it is developed and sometimes run on
  // Windows, where C:/… is absolute. A POSIX-only check refused every path
  // there while behaving perfectly on the Pi, which is the worst shape a bug
  // can take: invisible wherever you are testing.
  const windowsInUse = ['D:/magpie/data', 'D:/magpie/db'];
  const verdict = assessCleanup({ target: 'C:/Users/me/AppData/magpie-old', inUse: windowsInUse });
  assert.equal(verdict.ok, true);

  // Backslashes are the same path.
  assert.equal(assessCleanup({ target: 'D:\magpie\data', inUse: windowsInUse }).ok, false);

  // A drive letter is the root, not a directory, so C:/magpie is one level
  // deep and refused like /magpie is.
  const shallow = assessCleanup({ target: 'C:/magpie', inUse: windowsInUse });
  assert.equal(shallow.ok, false);
  assert.match(shallow.reason, /too close to the root/);

  // And something with no root at all is still refused.
  const relative = assessCleanup({ target: 'magpie/old', inUse: windowsInUse });
  assert.equal(relative.ok, false);
  assert.match(relative.reason, /absolute/);
});

test('stranded directories are found by shape, not by name', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'magpie-roots-'));

  // An old Magpie directory, named nothing in particular.
  const stranded = path.join(root, 'footage-2024');
  await mkdir(path.join(stranded, 'recordings'), { recursive: true });
  await mkdir(path.join(stranded, 'clips'), { recursive: true });
  await writeFile(path.join(stranded, 'recordings', 'a.mp4'), Buffer.alloc(4096));

  // The one in use, which must never be offered however much it looks right.
  const live = path.join(root, 'current');
  await mkdir(path.join(live, 'recordings'), { recursive: true });
  await mkdir(path.join(live, 'clips'), { recursive: true });

  // Someone's media library, which has the wrong shape.
  const library = path.join(root, 'movies');
  await mkdir(path.join(library, 'recordings'), { recursive: true });
  await writeFile(path.join(library, 'the-thing-1982.mkv'), Buffer.alloc(8));

  // And a directory called magpie that is not one. Name counts for nothing.
  const decoy = path.join(root, 'magpie-backup');
  await mkdir(decoy, { recursive: true });
  await writeFile(path.join(decoy, 'notes.txt'), Buffer.alloc(4));

  const found = await findStrandedDataDirs({ roots: [root], inUse: [live, path.join(root, 'db')] });

  assert.deepEqual(
    found.map((f) => f.path),
    [stranded],
    'only the one with Magpie\'s shape, and not the live one',
  );
  assert.equal(found[0].bytes, 4096);
});

test('a missing root is not an error', async () => {
  const found = await findStrandedDataDirs({ roots: ['/not/here', '/also/not'], inUse: ['/data'] });
  assert.deepEqual(found, []);
});


/**
 * Deleting an event deletes the files named in its row, and the check below is
 * the only thing standing between a row somebody edited and an unlink outside
 * the data directory.
 */
test('a file is only deletable from inside its own data directory', () => {
  assert.equal(isInsideDir('/data/snapshots/cam/abc.jpg', '/data'), true);
  assert.equal(isInsideDir('/data', '/data'), true);
  // Windows, where Magpie also runs.
  assert.equal(isInsideDir(String.raw`D:\magpie\clips\x.mp4`, 'D:/magpie'), true);

  // A sibling directory whose name merely starts the same way.
  assert.equal(isInsideDir('/database/secrets', '/data'), false);
  // Climbing out, however it is spelled.
  assert.equal(isInsideDir('/data/../etc/passwd', '/data'), false);
  assert.equal(isInsideDir('/etc/passwd', '/data'), false);
  assert.equal(isInsideDir('/', '/data'), false);
});
