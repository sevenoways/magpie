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

import {
  Recorder,
  clipReadiness,
  examineMp4,
  inspectMp4,
  mp4IsComplete,
} from '../packages/pipeline/dist/recorder.js';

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

async function recorderOn(dir, files, onSegment) {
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
    onSegment,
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

/**
 * Listing segments without touching them.
 *
 * The listing used to stat every file to collect a size. Nothing but the event
 * store ever read that size, and the cost was ruinous: four libuv threads,
 * tens of thousands of segments on a NAS, a scan every five seconds, and every
 * other file read in the process — the dashboard's own JavaScript — queued
 * behind the share indefinitely.
 *
 * So these pin both halves of the bargain. A plain listing must not let
 * "nobody looked at the size" be mistaken for "the file is empty", which would
 * quietly make every clip unextractable. And the few segments that do get
 * stored must still arrive with their real size.
 */
const at = (h, mi, sec) => new Date(2026, 11, 1, h, mi, sec).getTime();

test('a plain listing reports no size, because it did not look', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-listing-'));
  try {
    const { recorder } = await recorderOn(dir, {
      '20261201-095500.mp4': fakeSegment(),
      '20261201-095510.mp4': fakeSegment(),
      'notes.txt': Buffer.from('not a segment'),
    });

    const segments = await recorder.listSegments();
    assert.equal(segments.length, 2);
    // Times, order and which file is still open, all out of the names.
    assert.equal(segments[0].startedAt, at(9, 55, 0));
    assert.equal(segments[0].endsAt, at(9, 55, 10));
    assert.equal(segments[0].finalised, true);
    assert.equal(segments[1].finalised, false);
    // And no size, because nobody asked for one.
    assert.equal(segments[0].size, undefined);
    assert.equal(segments[1].size, undefined);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('an unknown size is footage, not an empty file', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-unknown-size-'));
  try {
    const { recorder } = await recorderOn(dir, {
      '20261201-095500.mp4': fakeSegment(),
      '20261201-095510.mp4': fakeSegment(),
      '20261201-095520.mp4': fakeSegment(),
    });

    const segments = await recorder.listSegments();
    // The window falls inside the first two, both closed. Were an absent size
    // read as zero bytes, this would say "absent" and no clip would ever be
    // cut again.
    assert.equal(clipReadiness(segments, at(9, 55, 1), at(9, 55, 11)), 'ready');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('a segment handed to the store still carries its size', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-sized-'));
  try {
    const bytes = fakeSegment(8192);
    const announced = [];
    const { recorder } = await recorderOn(
      dir,
      { '20261201-095500.mp4': bytes, '20261201-095510.mp4': fakeSegment() },
      (seg) => announced.push(seg),
    );

    await recorder.scanForNew();

    // Only the closed one, and with the size the file really is: the store
    // records bytes, and this is the one place a stat is worth its cost.
    assert.equal(announced.length, 1);
    assert.equal(announced[0].startedAt, at(9, 55, 0));
    assert.equal(announced[0].size, bytes.length);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

/**
 * Why a listing takes a time range.
 *
 * `extractClipWhenReady` polls while it waits for the segment holding an
 * event's last seconds to close: every two seconds, for up to eighty, per
 * event. On the install this was written for that meant building an array of
 * 33,613 segment objects each time, several events at once, and V8 reached its
 * heap limit and aborted. The Supervisor's watchdog restarted the add-on, the
 * face pipeline — which holds its queue in memory and waits three minutes for
 * footage — lost everything it was waiting on, and no face was ever stored.
 *
 * So the range is not an optimisation. It is the difference between polling
 * costing a few objects and costing the whole archive.
 *
 * The catch is `finalised`, which is global: a segment is closed because
 * another one came after it, and the only genuinely open segment is the newest
 * on disk. A range must not make the last segment *it* returns look open.
 */
test('a listing can be asked for one window, and still knows what is open', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-range-'));
  try {
    const files = {};
    // 10:00:00 to 10:04:50, ten seconds apart: thirty segments.
    for (let i = 0; i < 30; i += 1) {
      const d = new Date(2026, 11, 1, 10, 0, i * 10);
      const name =
        `2026120${1}-${String(d.getHours()).padStart(2, '0')}` +
        `${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}.mp4`;
      files[name] = fakeSegment();
    }
    const { recorder } = await recorderOn(dir, files);

    const whole = await recorder.listSegments();
    assert.equal(whole.length, 30);

    // A window inside the middle of the archive.
    const window = await recorder.listSegments({ from: at(10, 1, 5), to: at(10, 1, 25) });
    // The one that was open when the window began, through the one that was
    // open when it ended: 10:01:00, :10, :20.
    assert.deepEqual(
      window.map((s) => s.startedAt),
      [at(10, 1, 0), at(10, 1, 10), at(10, 1, 20)],
    );
    // All closed. The segment after each of them exists, even though this
    // listing did not return it.
    assert.deepEqual(
      window.map((s) => s.finalised),
      [true, true, true],
    );
    // Bounds come from the real next segment, not from segmentSeconds.
    assert.equal(window[0].endsAt, at(10, 1, 10));
    assert.equal(clipReadiness(window, at(10, 1, 5), at(10, 1, 25)), 'ready');

    // A window running past the end still finds the open segment open, and
    // asking for it is not the same as asking for everything.
    const tail = await recorder.listSegments({ from: at(10, 4, 45), to: at(10, 9, 0) });
    assert.deepEqual(
      tail.map((s) => s.startedAt),
      [at(10, 4, 40), at(10, 4, 50)],
    );
    assert.deepEqual(
      tail.map((s) => s.finalised),
      [true, false],
    );

    // Before anything was recorded: nothing covers it.
    const early = await recorder.listSegments({ from: at(9, 0, 0), to: at(9, 30, 0) });
    assert.equal(early.length, 0);
    assert.equal(clipReadiness(early, at(9, 0, 0), at(9, 30, 0)), 'absent');

    // A window starting before the first segment but reaching into it gets it.
    const opening = await recorder.listSegments({ from: at(9, 59, 0), to: at(10, 0, 5) });
    assert.deepEqual(
      opening.map((s) => s.startedAt),
      [at(10, 0, 0)],
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

/**
 * The held listing, and the one change it must not get wrong.
 *
 * `orderedNames` keeps the directory listing for a second so that forty clip
 * loops polling at once share one readdir instead of each doing their own over
 * SMB. A listing a second old is harmless when the only change is a file
 * appearing — the caller is polling anyway. A file *disappearing* is not: a
 * listing that still names a deleted segment would have retention try to
 * delete it twice and a clip try to read it. So deletion drops the listing.
 */
test('deleting a segment is visible to the next listing at once', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-forget-'));
  try {
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    const stamp = (d) =>
      `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}` +
      `${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}` +
      `${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}.mp4`;
    // Two old ones, because a segment ends where the next begins: an old
    // segment followed only by a new one is reckoned to run until today.
    const ancient = stamp(old);
    const ancientNext = stamp(new Date(old.getTime() + 10_000));
    const now = stamp(new Date());

    const { recorder } = await recorderOn(dir, {
      [ancient]: fakeSegment(),
      [ancientNext]: fakeSegment(),
      [now]: fakeSegment(),
    });

    // Warms the listing, so what follows is the stale-cache case and not a
    // cold one.
    assert.equal((await recorder.listSegments()).length, 3);

    // Forty days old, against a three-day retention: it goes.
    const deleted = await recorder.enforceRetention([]);
    assert.equal(deleted, 1);

    // Immediately, with no wait for the second to elapse.
    const left = await recorder.listSegments();
    assert.deepEqual(
      left.map((s) => path.basename(s.path)),
      [ancientNext, now],
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

/**
 * Why it could not be read.
 *
 * The Pi's log carried thousands of "could not read X.mp4; leaving it alone"
 * lines and not one word about the cause. A share that has gone away, a file
 * deleted underneath us and a process out of descriptors all produced that
 * same sentence, and they want three different responses.
 */
test('an unreadable segment says which failure it was', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-why-'));
  try {
    const gone = await examineMp4(path.join(dir, 'gone.mp4'));
    assert.equal(gone.verdict, 'unknown');
    assert.equal(gone.reason, 'ENOENT');

    // A verdict reached by actually reading the boxes carries no reason,
    // because there is nothing to explain.
    const whole = path.join(dir, 'whole.mp4');
    await fsp.writeFile(whole, fakeSegment());
    assert.deepEqual(await examineMp4(whole), { verdict: 'complete' });
    assert.equal(await inspectMp4(whole), 'complete');

    const cut = path.join(dir, 'cut.mp4');
    await fsp.writeFile(cut, fakeSegment().subarray(0, 2048));
    assert.deepEqual(await examineMp4(cut), { verdict: 'truncated' });
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

/**
 * A segment that is gone is not a segment that cannot be read.
 *
 * Both arrive as `unknown`, and treating them alike meant a file retention had
 * already deleted was re-opened, failed and logged on every pass, forever —
 * which is what filled the add-on log and pushed everything else out of it.
 */
test('a segment that vanished is forgotten rather than asked about forever', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-vanished-'));
  try {
    const { recorder, segmentDir } = await recorderOn(dir, {
      '20251101-100000.mp4': fakeSegment(),
      '20251101-100010.mp4': fakeSegment(),
      // The newest is the one ffmpeg still has open, so it is never judged.
      '20251101-100020.mp4': fakeSegment(),
    });
    assert.equal(await recorder.sweepUnreadable(5_000), 2);
    assert.equal(recorder.debugCounts().usable, 2);

    // A second recorder on the same directory starts with no verdicts, and
    // one of the files is taken away the way retention takes it.
    await fsp.rm(path.join(segmentDir, '20251101-100000.mp4'));
    const lines = [];
    const { recorder: second } = await recorderOn(dir, {});
    second.opts.log = { ...quiet, debug: (m) => lines.push(m) };
    await second.sweepUnreadable(5_000);

    // Nothing is complained about: the survivor is readable, and the one that
    // is gone is written off silently rather than asked about again.
    assert.deepEqual(lines.filter((m) => m.includes('could not read')), []);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('recording switched off still prunes the footage already on disk', async () => {
  // The reason this exists. Someone whose NVR already keeps the footage turns
  // continuous recording off, and the several hundred gigabytes Magpie wrote
  // before they did must still drain. An earlier arrangement built no
  // recorder at all when recording was off, so nothing was left that knew how
  // to delete a segment and the disk stayed full for good.
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-off-'));
  try {
    const pad = (n) => String(n).padStart(2, '0');
    const name = (at) => {
      const d = new Date(at);
      return (
        `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
        `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.mp4`
      );
    };
    // Three, because a segment ends where the next one starts: with only an
    // old one and a new one, the old one reads as a nine-day segment that
    // runs up to the present and nothing is past its retention.
    const stale = name(Date.now() - 9 * 86_400_000);
    const alsoStale = name(Date.now() - 9 * 86_400_000 + 10_000);
    const fresh = name(Date.now() - 60_000);
    const segmentDir = path.join(dir, 'recordings', 'cam1');
    await fsp.mkdir(segmentDir, { recursive: true });
    for (const n of [stale, alsoStale, fresh]) {
      await fsp.writeFile(path.join(segmentDir, n), fakeSegment());
    }

    const off = new Recorder({
      cameraId: 'cam1',
      url: 'rtsp://example/stream',
      dataDir: dir,
      // Would throw if start() ever tried to spawn it, which is the other
      // half of what this asserts.
      ffmpegPath: 'definitely-not-a-real-binary',
      config: {
        enabled: false,
        segmentSeconds: 10,
        retainDays: 3,
        retainEventDays: 30,
        preCapture: 5,
        postCapture: 5,
      },
      log: quiet,
      onSegment() {},
    });

    await off.start();

    const deleted = await off.enforceRetention([]);
    assert.equal(deleted, 1, 'the segment past its retention should have gone');
    assert.equal(await exists(path.join(segmentDir, stale)), false);
    // This one ends where the fresh segment begins, so by the same rule it
    // still counts as current footage.
    assert.equal(await exists(path.join(segmentDir, alsoStale)), true);
    assert.equal(await exists(path.join(segmentDir, fresh)), true);
    await off.stop();
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
