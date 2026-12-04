/**
 * Throwing away recordings that can never be played.
 *
 * Every unclean stop leaves a segment with no moov atom, and this install had
 * several hundred of them: unplayable, re-read and complained about at every
 * start, and held on disk by retention as if they were footage.
 *
 * These tests exist because the cleanup deletes somebody's recordings. The
 * interesting cases are all the ones where it must not: the segment ffmpeg
 * still has open, and — the one that would be expensive to get wrong — a file
 * that could not be read because the storage went away rather than because
 * ffmpeg never finished it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fsp from 'node:fs/promises';

import { Recorder, inspectMp4, mp4IsComplete } from '../packages/pipeline/dist/recorder.js';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** A minimally valid mp4: ftyp, mdat, moov, each box claiming its true size. */
function fakeSegment(mdatBytes = 4096) {
  const box = (type, payload) => {
    const b = Buffer.alloc(8 + payload);
    b.writeUInt32BE(8 + payload, 0);
    b.write(type, 4, 'latin1');
    return b;
  };
  return Buffer.concat([box('ftyp', 24), box('mdat', mdatBytes), box('moov', 512)]);
}

async function recorderOn(dir, files) {
  const segmentDir = path.join(dir, 'recordings', 'cam1');
  await fsp.mkdir(segmentDir, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) {
    await fsp.writeFile(path.join(segmentDir, name), bytes);
  }
  const recorder = new Recorder({
    cameraId: 'cam1',
    url: 'rtsp://example/stream',
    dataDir: dir,
    ffmpegPath: 'ffmpeg',
    config: {
      enabled: true,
      segmentSeconds: 10,
      retainDays: 3,
      retainEventDays: 30,
      preCapture: 5,
      postCapture: 5,
    },
    log: quiet,
  });
  return { recorder, segmentDir };
}

const exists = async (file) => {
  try {
    await fsp.stat(file);
    return true;
  } catch {
    return false;
  }
};

test('a verdict distinguishes "cut off" from "could not read it"', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-verdict-'));
  try {
    const whole = path.join(dir, 'whole.mp4');
    await fsp.writeFile(whole, fakeSegment());
    assert.equal(await inspectMp4(whole), 'complete');

    const cut = path.join(dir, 'cut.mp4');
    await fsp.writeFile(cut, fakeSegment().subarray(0, 2048));
    assert.equal(await inspectMp4(cut), 'truncated');

    // Nothing there to judge. This is also what a NAS that unmounted looks
    // like, and the old boolean reported it identically to "truncated" —
    // which is the difference between tidying up and deleting the archive.
    assert.equal(await inspectMp4(path.join(dir, 'gone.mp4')), 'unknown');

    // An empty file is junk, and saying so is safe: it holds nothing.
    const empty = path.join(dir, 'empty.mp4');
    await fsp.writeFile(empty, Buffer.alloc(0));
    assert.equal(await inspectMp4(empty), 'truncated');

    // The old boolean still answers the old question.
    assert.equal(await mp4IsComplete(whole), true);
    assert.equal(await mp4IsComplete(cut), false);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('the sweep removes unfinished segments and keeps the rest', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-sweep-'));
  try {
    const good = fakeSegment();
    const cut = good.subarray(0, 2048);
    const { recorder, segmentDir } = await recorderOn(dir, {
      '20261201-095500.mp4': good,
      '20261201-095510.mp4': cut,
      '20261201-095520.mp4': cut,
      '20261201-095530.mp4': good,
      // Newest: this is the one ffmpeg still has open. It is incomplete for
      // the best of reasons and deleting it would be deleting live footage.
      '20261201-095540.mp4': cut,
      // Not ours. Magpie only ever touches files it named itself.
      'holiday.mp4': cut,
    });

    const checked = await recorder.sweepUnreadable();
    assert.equal(checked, 4, 'the open segment and the stranger are not inspected');

    const left = (await fsp.readdir(segmentDir)).sort();
    assert.deepEqual(left, [
      '20261201-095500.mp4',
      '20261201-095530.mp4',
      '20261201-095540.mp4',
      'holiday.mp4',
    ]);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('a sweep that runs out of time leaves the rest for next time', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-budget-'));
  try {
    const cut = fakeSegment().subarray(0, 2048);
    const files = {};
    for (let i = 0; i < 30; i++) {
      files[`20261201-0955${String(i).padStart(2, '0')}.mp4`] = cut;
    }
    const { recorder, segmentDir } = await recorderOn(dir, files);

    // No time at all: it must stop rather than work through the archive.
    assert.equal(await recorder.sweepUnreadable(-1), 0);
    assert.equal((await fsp.readdir(segmentDir)).length, 30);

    // Given time, it clears everything except the open segment.
    await recorder.sweepUnreadable(30_000);
    assert.deepEqual(await fsp.readdir(segmentDir), ['20261201-095529.mp4']);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('unreadable storage costs nothing: no deletion, and it is asked again', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-blip-'));
  try {
    const { recorder, segmentDir } = await recorderOn(dir, {
      '20261201-095500.mp4': fakeSegment(),
      '20261201-095510.mp4': fakeSegment(),
    });

    // The directory is gone, as it is when a NAS drops: listSegments finds
    // nothing, so nothing is judged and nothing is deleted.
    const moved = path.join(dir, 'elsewhere');
    await fsp.rename(segmentDir, moved);
    assert.equal(await recorder.sweepUnreadable(), 0);

    // Back again, and the files are all still there.
    await fsp.rename(moved, segmentDir);
    await recorder.sweepUnreadable();
    assert.equal((await fsp.readdir(segmentDir)).length, 2);
    assert.equal(await exists(path.join(segmentDir, '20261201-095500.mp4')), true);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
