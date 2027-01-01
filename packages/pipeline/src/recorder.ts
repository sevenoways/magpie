import { spawn } from 'node:child_process';
import { mkdir, open, readdir, stat, statfs, unlink, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Logger, RecordConfig } from '@magpie/sdk';
import { SupervisedFfmpeg, recordStreamArgs } from './ffmpeg.js';
import { WindowIndex } from './windows.js';

/** Segment filenames are written by ffmpeg's strftime and parsed back to get a
 *  start time. Keeping the timestamp in the name means segment discovery needs
 *  no sidecar index that could drift out of sync with what is on disk. */
const SEGMENT_PATTERN = '%Y%m%d-%H%M%S.mp4';
const SEGMENT_NAME_RE = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.mp4$/;

export interface Segment {
  path: string;
  startedAt: number;
  /**
   * Bytes, when somebody has asked for them.
   *
   * Absent from a plain listing, because a size costs a stat per file and
   * nothing but the store needs one. See `listSegments` for why that matters.
   * Undefined means "not looked up", never "empty": zero-length segments do
   * happen when ffmpeg is killed mid-write, and the two must not be confused.
   */
  size?: number;
  /**
   * When this segment's footage ends, derived from the NEXT segment's start
   * rather than from `segmentSeconds`.
   *
   * The configured length is a request, not a promise: ffmpeg's segment muxer
   * can only cut on a keyframe, so a stream with a long GOP produces segments
   * several times the configured length. Measured here: 16.7s segments from a
   * 5s setting. Anything that trusted the configured value was computing clip
   * windows and retention against times the footage does not actually span.
   */
  endsAt: number;
  /**
   * False for the newest segment, which ffmpeg still has open.
   *
   * An mp4 being written has no moov atom until it is closed, so it cannot be
   * read at all — ffmpeg reports "moov atom not found", and the concat demuxer
   * silently yields nothing. A later segment existing is proof this one was
   * closed.
   */
  finalised: boolean;
}

export interface RecorderOptions {
  cameraId: string;
  url: string;
  dataDir: string;
  ffmpegPath: string;
  config: RecordConfig;
  log: Logger;
  transport?: 'tcp' | 'udp';
  timeoutFlag?: '-stimeout' | '-timeout' | null;
  onSegment?: (segment: Segment) => void;
}

/**
 * Continuous segmented recording, plus event clip extraction.
 *
 * Two ideas carry this file. First, record by stream copy
 * into short segments rather than holding one enormous file open: a crash costs
 * you ten seconds, not the day. Second, retain on two clocks — a short one for
 * everything and a long one for footage that overlaps a detection — so you can
 * keep a month of the moments that mattered without keeping a month of an empty
 * driveway.
 */
/** What the disk check has decided to do. */
export type RoomAction = 'ok' | 'prune' | 'stop' | 'resume';

/**
 * Decide what to do about the room left, separately from doing it.
 *
 * Pure, and exported, because this decision is the reason recording is safe
 * to ship again after 2.0 removed it, and a safety mechanism that is only
 * exercised by a full disk is a safety mechanism nobody has tested.
 *
 * `free` of undefined means the disk would not say — a NAS that has gone
 * away, typically. That is not the same as "no room": pausing on a failed
 * stat would stop recording every time the share hiccups, and the writes
 * themselves fail loudly enough without help.
 */
export function roomAction(opts: {
  free: number | undefined;
  floorBytes: number;
  paused: boolean;
  /** Whether there is any closed segment left that could be deleted. */
  canDelete: boolean;
}): RoomAction {
  const { free, floorBytes, paused, canDelete } = opts;
  // Not a number is not a floor. NaN fails every comparison below, so
  // without this the function falls through to 'stop' and recording stops
  // on a disk that is nearly empty — which is exactly what 3.0.0 did when a
  // stale config left minFreeGb undefined. Refusing to record is the worst
  // possible reading of "I could not work out the limit".
  if (!Number.isFinite(floorBytes) || floorBytes <= 0) return 'ok';
  if (free === undefined) return 'ok';
  if (free >= floorBytes) return paused ? 'resume' : 'ok';
  if (canDelete) return 'prune';
  return paused ? 'ok' : 'stop';
}

export class Recorder {
  private ffmpeg?: SupervisedFfmpeg;
  private readonly segmentDir: string;
  private roomTimer?: NodeJS.Timeout;
  /** True while recording is stopped for want of room. */
  private paused = false;
  private readonly clipDir: string;
  private seen = new Set<string>();
  /** Unreadable segments removed since the last report, so one line can say
   *  it instead of one line per file. */
  private discarded = 0;
  /** Per-segment verdict from inspectMp4. A closed segment never changes,
   *  so one check per file is enough for the life of the process. */
  private usable = new Map<string, boolean>();

  /** The last directory listing, and when it was taken. See `orderedNames`. */
  private names: { at: number; value: string[] } | undefined;

  private namesInFlight: Promise<string[]> | undefined;
  private scanTimer?: NodeJS.Timeout;

  constructor(private readonly opts: RecorderOptions) {
    this.segmentDir = path.join(opts.dataDir, 'recordings', opts.cameraId);
    this.clipDir = path.join(opts.dataDir, 'clips', opts.cameraId);
  }

  /** How often to look at how much room is left. */
  private static readonly ROOM_EVERY_MS = 30_000;

  /** Free space now, in bytes, or undefined if the disk will not say. */
  private async freeBytes(): Promise<number | undefined> {
    try {
      const fs = await statfs(this.segmentDir);
      return fs.bavail * fs.bsize;
    } catch (err) {
      // A NAS that has gone away answers nothing. Treated as "do not know"
      // rather than "no room": pausing recording because a stat failed would
      // be the wrong call, and the writes themselves will fail loudly enough.
      this.opts.log.debug(`[rec:${this.opts.cameraId}] cannot read free space: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * Delete the oldest footage until there is room again.
   *
   * Oldest first, event footage included. Keeping a week of the drive and
   * losing the snapshots instead is not a trade worth making: footage is the
   * only thing here that can be regenerated simply by waiting, and it is the
   * only thing measured in hundreds of gigabytes. Age retention still runs
   * underneath this and still protects event footage for longer; this is what
   * happens when footage arrives faster than the days tick by.
   */
  async makeRoom(target: number): Promise<number> {
    const segments = (await this.listSegments()).sort((a, b) => a.startedAt - b.startedAt);
    let deleted = 0;
    for (const seg of segments) {
      // Never the one ffmpeg still has open: deleting it does not free the
      // space, because the handle is still held, and it kills the recording.
      if (!seg.finalised) continue;
      const free = await this.freeBytes();
      if (free === undefined || free >= target) break;
      try {
        await unlink(seg.path);
        this.seen.delete(seg.path);
        this.usable.delete(seg.path);
        this.forgetNames();
        deleted++;
      } catch {
        // Already gone, or not ours to delete. Either way, try the next.
      }
    }
    return deleted;
  }

  /**
   * Stop recording rather than fill the disk.
   *
   * This is why recording is safe to have back. 2.0 removed it because two
   * channels at about 4 GB an hour filled a 500 GB share in under a week and
   * then every write failed with ENOSPC — the snapshots and the face crops
   * included, which have nothing to do with recording. Age retention alone
   * could not prevent that: it deletes by the calendar, and the calendar does
   * not care how fast the footage is arriving.
   *
   * So footage yields first, and if deleting all of it is still not enough,
   * recording stops and says so. Magpie keeps recognising faces either way,
   * which is the part an NVR cannot do.
   */
  private async checkRoom(): Promise<void> {
    const floor = Math.max(this.opts.config.minFreeGb, 0) * 1_000_000_000;
    if (floor <= 0) return;
    const free = await this.freeBytes();
    if (free === undefined) return;

    const closed = (await this.listSegments()).filter((seg) => seg.finalised);
    const action = roomAction({
      free,
      floorBytes: floor,
      paused: this.paused,
      canDelete: closed.length > 0,
    });

    if (action === 'resume') {
      this.paused = false;
      this.opts.log.info(
        `[rec:${this.opts.cameraId}] ${(free / 1e9).toFixed(1)} GB free again; recording resumed`,
      );
      this.startFfmpeg();
      return;
    }
    if (action === 'ok') return;

    if (action === 'prune') {
      // Aim past the floor, not at it, or every single segment written from
      // here on trips the check and deletes one behind it.
      const deleted = await this.makeRoom(floor * 1.2);
      const after = (await this.freeBytes()) ?? free;
      if (deleted) {
        this.opts.log.warn(
          `[rec:${this.opts.cameraId}] disk was down to ${(free / 1e9).toFixed(1)} GB free; ` +
            `deleted ${deleted} segment(s) of the oldest footage, now ${(after / 1e9).toFixed(1)} GB`,
        );
      }
      if (after >= floor) return;
    }

    // Either there was nothing left to delete, or deleting it was not enough.
    if (!this.paused) {
      this.paused = true;
      this.ffmpeg?.stop();
      this.ffmpeg = undefined;
      const now = (await this.freeBytes()) ?? free;
      this.opts.log.warn(
        `[rec:${this.opts.cameraId}] stopped recording: only ${(now / 1e9).toFixed(1)} GB free, ` +
          `below the ${this.opts.config.minFreeGb} GB floor, and there is no more footage to delete. ` +
          'Faces, snapshots and notifications keep working. Recording resumes on its own ' +
          'when there is room.',
      );
    }
  }

  /** The recording process itself, so pausing can put it back. */
  private startFfmpeg(): void {
    const args = recordStreamArgs({
      url: this.opts.url,
      outputPattern: path.join(this.segmentDir, SEGMENT_PATTERN),
      segmentSeconds: this.opts.config.segmentSeconds,
      transport: this.opts.transport,
      timeoutFlag: this.opts.timeoutFlag,
    });
    this.ffmpeg = new SupervisedFfmpeg({
      ffmpegPath: this.opts.ffmpegPath,
      args,
      log: this.opts.log,
      scope: `rec:${this.opts.cameraId}`,
    });
    this.ffmpeg.start();
  }

  async start(): Promise<void> {
    if (!this.opts.config.enabled) {
      this.opts.log.info(`[rec:${this.opts.cameraId}] recording disabled`);
      return;
    }
    await mkdir(this.segmentDir, { recursive: true });
    await mkdir(this.clipDir, { recursive: true });

    // Pre-seed the seen set so existing files from a previous run do not all
    // fire as "new segment" events on startup.
    for (const seg of await this.listSegments()) this.seen.add(seg.path);

    // Clear out what earlier crashes left behind. Deliberately not awaited:
    // it reads the header of every segment it looks at, and on a NAS holding
    // three days of footage that is tens of thousands of files. Recording
    // must start now, not after a housekeeping pass.
    void this.sweepUnreadable();

    this.startFfmpeg();

    // Before the first segment, not after the disk is full.
    void this.checkRoom();

    // ffmpeg writes segments itself, so we poll the directory rather than
    // watch stdout. Polling is slightly crude but immune to the fs.watch
    // inconsistencies across platforms, and a few seconds of latency on
    // noticing a finished segment costs nothing.
    this.scanTimer = setInterval(() => void this.scanForNew(), 5_000);
    this.scanTimer.unref();
    this.roomTimer = setInterval(() => void this.checkRoom(), Recorder.ROOM_EVERY_MS);
    this.roomTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.scanTimer = undefined;
    if (this.roomTimer) clearInterval(this.roomTimer);
    this.roomTimer = undefined;
    this.paused = false;
    this.ffmpeg?.stop();
    this.ffmpeg = undefined;
  }

  private async scanForNew(): Promise<void> {
    try {
      for (const seg of await this.listSegments()) {
        // Only announce a segment once ffmpeg has closed it. Announcing the
        // open one would hand consumers a file that cannot be read and a
        // size and duration that are both still growing — the segment store
        // used to record the configured length and the size at first sight,
        // neither of which was ever the truth.
        if (!seg.finalised) continue;
        if (this.seen.has(seg.path)) continue;
        this.seen.add(seg.path);
        // Nor announce one ffmpeg was killed partway through: it is indexed
        // as footage and offered for playback, and it cannot be played.
        if (!(await this.isUsable(seg))) continue;
        // Its size, here and nowhere else: this is the handful of segments
        // that get stored, rather than every file on the share.
        const sized = await this.withSize(seg);
        if (sized) this.opts.onSegment?.(sized);
      }
      this.reportDiscarded();
    } catch (err) {
      this.opts.log.debug(`[rec:${this.opts.cameraId}] scan failed: ${(err as Error).message}`);
    }
  }

  /**
   * Say what was thrown away, once, and only when there was something.
   *
   * The first scan after a crash finds every unfinished segment at once. Said
   * one file at a time that is several hundred identical warnings in the space
   * of a second, which is how a real problem becomes something people scroll
   * past.
   */
  private reportDiscarded(): void {
    if (!this.discarded) return;
    this.opts.log.info(
      `[rec:${this.opts.cameraId}] removed ${this.discarded} unfinished segment(s): ` +
        'ffmpeg was killed partway through writing them, so they have no moov atom ' +
        'and can never be played',
    );
    this.discarded = 0;
  }

  /**
   * Remove segments earlier crashes left half-written.
   *
   * The periodic scan cannot do this: `start` pre-seeds every existing file
   * into `seen` so a restart does not re-announce the whole archive as new
   * footage, which also means the scan never looks at any of them again. So
   * the backlog needs asking for explicitly, once per start.
   *
   * Bounded by time rather than by a file count, because what makes this
   * expensive is not how many files there are but how slow the disk is, and a
   * budget in milliseconds is the only one that means the same thing on a NVMe
   * and on a NAS over wifi. Whatever it does not reach this time it reaches on
   * the next start, and retention is still removing old footage underneath it
   * either way.
   */
  async sweepUnreadable(budgetMs = SWEEP_BUDGET_MS): Promise<number> {
    const deadline = Date.now() + budgetMs;
    let checked = 0;
    try {
      for (const seg of await this.listSegments()) {
        // Never the one ffmpeg has open, and never one already judged.
        if (!seg.finalised || this.usable.has(seg.path)) continue;
        if (Date.now() > deadline) {
          this.opts.log.debug(
            `[rec:${this.opts.cameraId}] segment sweep ran out of time after ${checked} file(s)`,
          );
          break;
        }
        await this.isUsable(seg);
        checked++;
      }
    } catch (err) {
      this.opts.log.debug(`[rec:${this.opts.cameraId}] sweep failed: ${(err as Error).message}`);
    }
    this.reportDiscarded();
    return checked;
  }

  /** Sizes of what this recorder remembers, for the memory line. */
  debugCounts(): Record<string, number> {
    return {
      seen: this.seen.size,
      usable: this.usable.size,
      namesHeld: this.names?.value.length ?? 0,
    };
  }

  /**
   * Segments on disk for this camera, oldest first.
   *
   * One readdir, no stats, and — when a range is given — objects built only
   * for the segments that could overlap it.
   *
   * Both halves of that were paid for in production. The stats went first:
   * Node runs filesystem calls on libuv's four-thread pool, and statting tens
   * of thousands of files on a NAS every five seconds kept the pool full for
   * as long as Magpie ran, so every other file read queued behind the share
   * and the dashboard never loaded.
   *
   * Removing them exposed the allocation underneath. `extractClipWhenReady`
   * polls this every two seconds for up to eighty seconds per event, and it
   * was materialising every segment ever recorded each time — 33,613 of them
   * on the install this was found on. A burst of events put a dozen of those
   * loops in flight at once, V8 could not collect fast enough, and the process
   * hit its heap limit and aborted:
   *
   *     FATAL ERROR: Reached heap limit Allocation failed
   *
   * every twenty minutes, all day, which is why nothing that takes longer than
   * twenty minutes — a face waiting for its footage, most of all — ever
   * finished. The stat removal did not cause that; it removed the I/O that had
   * been accidentally rate-limiting it.
   *
   * A clip wants the segments around one moment, so it should pay for those
   * and not for the archive.
   */
  async listSegments(range?: { from: number; to: number }): Promise<Segment[]> {
    const ordered = await this.orderedNames();
    if (!ordered.length) return [];

    let first = 0;
    let last = ordered.length - 1;
    if (range) {
      // A segment's footage runs from its own start to the next one's, so the
      // ones that can overlap the window begin at the last segment starting
      // at or before `from` and end at the last starting at or before `to`.
      const floor = (target: number): number => {
        let lo = 0;
        let hi = ordered.length - 1;
        let best = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (startOf(ordered[mid]!) <= target) {
            best = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        return best;
      };
      last = floor(range.to);
      // Every segment starts after the window: nothing covers it.
      if (last < 0) return [];
      first = Math.max(0, floor(range.from));
    }

    const out: Segment[] = [];
    for (let i = first; i <= last; i += 1) out.push(this.segmentAt(ordered, i));
    return out;
  }

  /**
   * The segment filenames, oldest first.
   *
   * Sorted as strings, which is also chronological: the names are
   * `%Y%m%d-%H%M%S.mp4`, where lexical order is time order. That means
   * ordering the archive costs a string sort and not one object.
   *
   * Held for a second, and shared. Giving `listSegments` a range made each
   * poll build three segment objects instead of 33,613, but every poll still
   * read and sorted the whole directory — and when a burst of events had forty
   * clip loops polling at once, that was forty readdirs of 33,613 entries
   * every two seconds, on a NAS. Which is the same load that starved the
   * dashboard in the first place, arriving through a different door.
   *
   * A second is safe because of what the callers are doing with it. The clip
   * loops poll every two seconds, waiting for a new segment to appear; a
   * listing up to a second old delays that by less than one poll. `scanForNew`
   * runs every five seconds and announces segments the moment it sees them, so
   * the same bound applies. Nothing here needs to-the-millisecond truth about
   * a directory that gains one file every ten seconds.
   *
   * Deleting a file invalidates it immediately, because that is the one change
   * a stale listing could get actively wrong.
   */
  private async orderedNames(): Promise<string[]> {
    const held = this.names;
    if (held && Date.now() - held.at < NAMES_TTL_MS) return held.value;
    // One reader at a time: concurrent pollers wait on the same readdir
    // rather than each starting their own.
    if (this.namesInFlight) return this.namesInFlight;
    this.namesInFlight = this.readNames();
    try {
      return await this.namesInFlight;
    } finally {
      this.namesInFlight = undefined;
    }
  }

  private async readNames(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.segmentDir);
    } catch {
      // Not cached: a share that has dropped should be asked again, not
      // remembered as empty for a second.
      return [];
    }
    const value = names.filter((name) => SEGMENT_NAME_RE.test(name)).sort();
    this.names = { at: Date.now(), value };
    return value;
  }

  /** Forget the held listing. Called after anything is deleted. */
  private forgetNames(): void {
    this.names = undefined;
  }

  /** Build one segment from its place in the ordered names. Only the newest
   *  of all of them is unfinalised, so the index is taken against the whole
   *  listing even when the caller wanted a slice of it. */
  private segmentAt(ordered: string[], i: number): Segment {
    const name = ordered[i]!;
    const nextName = ordered[i + 1];
    const startedAt = startOf(name);
    const nextStart = nextName === undefined ? undefined : startOf(nextName);
    return {
      path: path.join(this.segmentDir, name),
      startedAt,
      endsAt: nextStart ?? startedAt + this.opts.config.segmentSeconds * 1000,
      finalised: nextStart !== undefined,
    };
  }

  /** The segment with its size filled in, or undefined if it has gone. Worth
   *  a stat only for a segment being handed to something that stores it. */
  private async withSize(seg: Segment): Promise<Segment | undefined> {
    try {
      return { ...seg, size: (await stat(seg.path)).size };
    } catch {
      // Deleted since the listing; not an error, just no longer a segment.
      return undefined;
    }
  }

  /**
   * Delete segments that have outlived their retention.
   *
   * `eventWindows` are time ranges that a detection event covers. A segment
   * overlapping one of those gets the long retention; everything else gets the
   * short one.
   */
  async enforceRetention(eventWindows: Array<{ from: number; to: number }>): Promise<number> {
    const { retainDays, retainEventDays } = this.opts.config;
    const now = Date.now();
    const plainCutoff = now - retainDays * 86_400_000;
    const eventCutoff = now - retainEventDays * 86_400_000;
    let deleted = 0;

    // Built once, searched per segment. See WindowIndex for why this is not
    // the obvious `windows.some(...)` any more.
    const windows = new WindowIndex(eventWindows);

    let since = Date.now();
    for (const seg of await this.listSegments()) {
      // Breathe.
      //
      // Most segments are inside their retention and take the `continue`
      // below, which has nothing to await, so a long archive used to run the
      // whole sweep without once letting the event loop turn. The HTTP server
      // could not accept a connection and timers did not fire for as long as
      // it took. Yielding on a clock rather than a count keeps that bounded
      // whatever the machine's speed.
      if (Date.now() - since >= SWEEP_SLICE_MS) {
        await new Promise((resolve) => setImmediate(resolve));
        since = Date.now();
      }

      // seg.endsAt, not the configured length: under-estimating where a
      // segment ends means a segment that really does contain event footage
      // looks like ordinary footage and gets the short retention. That is
      // silent data loss of exactly the footage worth keeping.
      const segEnd = seg.endsAt;
      const overlapsEvent = windows.overlaps(seg.startedAt, segEnd);
      const cutoff = overlapsEvent ? eventCutoff : plainCutoff;
      if (segEnd >= cutoff) continue;
      try {
        await unlink(seg.path);
        this.seen.delete(seg.path);
        this.usable.delete(seg.path);
        this.forgetNames();
        deleted++;
      } catch (err) {
        this.opts.log.warn(`[rec:${this.opts.cameraId}] could not delete ${seg.path}: ${(err as Error).message}`);
      }
    }
    if (deleted) {
      this.opts.log.info(`[rec:${this.opts.cameraId}] retention removed ${deleted} segment(s)`);
    }
    return deleted;
  }

  /**
   * Wait until an event's footage is readable, then cut the clip.
   *
   * This is the entry point callers should use. A clip cannot be cut the
   * moment an event ends: the footage covering its final seconds is inside the
   * segment ffmpeg still has open, and an mp4 being written has no moov atom,
   * so it cannot be read at all.
   *
   * The obvious workaround — sleep for `segmentSeconds` and then cut — is
   * wrong, because the configured segment length is a request rather than a
   * promise. The muxer can only cut on a keyframe, so a 5s setting produced
   * 16.7s segments on the stream measured here, and the sleep expired with the
   * footage still unreadable. What follows instead waits for the thing that
   * actually matters: a later segment appearing, which is proof the one before
   * it was closed.
   */
  async extractClipWhenReady(opts: {
    eventId: string;
    from: number;
    to: number;
    /** Lets the caller abandon the wait on shutdown. */
    cancelled?: () => boolean;
  }): Promise<string | null> {
    const { preCapture, postCapture, segmentSeconds } = this.opts.config;
    const from = opts.from - preCapture * 1000;
    const to = opts.to + postCapture * 1000;
    const deadline = Date.now() + clipWaitMs(segmentSeconds);

    for (;;) {
      if (opts.cancelled?.()) return null;
      // The window's own segments, not the archive: this runs every two
      // seconds per waiting event.
      const state = clipReadiness(await this.listSegments({ from, to }), from, to);
      if (state === 'ready') break;
      if (state === 'absent') {
        this.opts.log.warn(
          `[rec:${this.opts.cameraId}] no clip for event ${opts.eventId}: ` +
            'no recorded segment covers that time',
        );
        return null;
      }
      if (Date.now() >= deadline) {
        // Recording has probably stopped, so the segment will never close.
        // Cut what is there anyway; extractClip validates the result and
        // throws it away if it is empty or under a second.
        this.opts.log.warn(
          `[rec:${this.opts.cameraId}] event ${opts.eventId}: gave up waiting for the open ` +
            'segment to close; cutting from what has been written',
        );
        break;
      }
      await delay(CLIP_POLL_MS);
    }

    if (opts.cancelled?.()) return null;
    return this.extractClip(opts);
  }

  /**
   * Build a single mp4 for an event by concatenating the segments it spans.
   *
   * One attempt, with no waiting: prefer `extractClipWhenReady` unless you
   * have already established that the footage is readable.
   *
   * Pre- and post-capture are applied here, which is the whole point: by the
   * time a detector is confident there is a person in frame, the interesting
   * part — them walking up to the door — is already seconds in the past. The
   * continuous buffer is what lets us hand back footage from before the event
   * was even recognised.
   */
  async extractClip(opts: {
    eventId: string;
    from: number;
    to: number;
  }): Promise<string | null> {
    const { preCapture, postCapture } = this.opts.config;
    const from = opts.from - preCapture * 1000;
    const to = opts.to + postCapture * 1000;

    const all = await this.listSegments({ from, to });
    const covering = all.filter(
      (seg) => seg.finalised && notEmpty(seg) && seg.startedAt <= to && seg.endsAt >= from,
    );
    // Drop the ones ffmpeg never finished writing. Checking here rather than
    // in listSegments keeps it to the few segments a clip needs instead of
    // every segment on disk, and the verdict is cached because a file that is
    // missing its moov atom will never grow one.
    const segments: Segment[] = [];
    for (const seg of covering) {
      if (!(await this.isUsable(seg))) continue;
      segments.push(seg);
    }
    if (segments.length < covering.length) {
      this.opts.log.warn(
        `[rec:${this.opts.cameraId}] event ${opts.eventId}: ` +
          `${covering.length - segments.length} of its segment(s) were never finished by ` +
          'ffmpeg and cannot be read; the clip will be short by that much',
      );
      this.reportDiscarded();
    }
    if (!segments.length) {
      // Distinguish the two reasons, because they call for different actions:
      // nothing recorded at all is a configuration problem, whereas the
      // footage still being written is a matter of waiting.
      const pending = all.some((seg) => !seg.finalised && seg.startedAt <= to && seg.endsAt >= from);
      this.opts.log.warn(
        `[rec:${this.opts.cameraId}] no clip for event ${opts.eventId}: ` +
          (covering.length
            ? 'the only segments covering it were never finished by ffmpeg'
            : pending
              ? 'the footage is still in the segment ffmpeg has open'
              : 'no recorded segment covers that time'),
      );
      return null;
    }

    await mkdir(this.clipDir, { recursive: true });
    const output = path.join(this.clipDir, `${opts.eventId}.mp4`);
    const listPath = path.join(this.clipDir, `${opts.eventId}.concat.txt`);

    // The concat demuxer takes a file list, and it resolves relative entries
    // against the LIST FILE's directory rather than the working directory.
    // Since the list lives in the clips folder, a relative segment path would
    // be looked up as clips/<relative-path> and fail. Absolute paths are the
    // only thing that is correct regardless of how dataDir was configured or
    // which directory the server was started from.
    const list = segments
      .map((s) => {
        const absolute = path.resolve(s.path).split('\\').join('/');
        // Single quotes are the demuxer's own escaping; an inner quote is
        // written as '\'' per its rules.
        return `file '${absolute.replace(/'/g, "'\\''")}'`;
      })
      .join('\n');
    await writeFile(listPath, `${list}\n`, 'utf8');

    // The clip starts at the first covering segment's boundary, not at the
    // exact requested moment, and this is not laziness.
    //
    // Stream copy cannot begin anywhere but a keyframe, and the segment muxer
    // cut these files precisely at the keyframes — measured here, a segment
    // contains exactly one, at its start. So seeking even 1.7s in leaves no
    // keyframe inside the window and ffmpeg writes an empty file while exiting
    // 0. That was the cause of every remaining empty clip: `-ss` before `-i`
    // or after it made no difference, because the frame being asked for does
    // not exist in a form that can be copied.
    //
    // Cutting tighter would mean re-encoding the first GOP, which this project
    // deliberately does not do. The cost of not doing it is a clip that opens
    // up to one segment early — more pre-capture than asked for, which is the
    // harmless direction to err in.
    const first = segments[0]!;
    const duration = Math.max(1, (to - first.startedAt) / 1000);

    const ok = await runToCompletion(
      this.opts.ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'concat',
        '-safe', '0',
        '-i', listPath,
        '-t', duration.toFixed(3),
        '-c', 'copy',
        '-movflags', '+faststart',
        '-y',
        output,
      ],
      this.opts.log,
    );

    await rm(listPath, { force: true });
    if (!ok) return null;

    // ffmpeg exits 0 having written a valid but EMPTY mp4 when the concat
    // input yielded no packets. Reporting that as a clip is worse than
    // reporting no clip: the UI offers a video that cannot play. So check the
    // file actually carries samples before claiming success.
    const frames = await mp4HasSamples(output);
    const seconds = await mp4DurationSeconds(output);
    if (!frames || (seconds !== null && seconds < MIN_CLIP_SECONDS)) {
      await rm(output, { force: true });
      this.opts.log.warn(
        `[rec:${this.opts.cameraId}] clip for event ${opts.eventId} discarded: ` +
          (frames
            ? `only ${seconds?.toFixed(2)}s of footage was available, the rest is still ` +
              'in the segment ffmpeg has open'
            : 'it came out empty'),
      );
      return null;
    }
    return output;
  }

  /**
   * Whether a closed segment can actually be read — and if not, remove it.
   *
   * A segment with no moov atom is not footage. Nothing can play it: not the
   * media browser, not ffmpeg, not VLC, and it will never grow the atom it is
   * missing, because the muxer writes moov last and the process that would
   * have written it is gone. Every unclean stop leaves one, and this
   * installation had accumulated several hundred — each one re-read and
   * complained about at every start, filling a minute of the log with
   * identical warnings and holding disk that retention was keeping for it.
   *
   * So they go. The conditions are narrow, because this deletes somebody's
   * recordings: the file must be a segment Magpie itself named, in this
   * camera's own directory, already closed by ffmpeg, and condemned by
   * actually reading its box chain rather than by failing to read it at all.
   */
  private async isUsable(seg: Segment): Promise<boolean> {
    const cached = this.usable.get(seg.path);
    if (cached !== undefined) return cached;

    const { verdict, reason } = await examineMp4(seg.path);
    if (verdict === 'complete') {
      this.usable.set(seg.path, true);
      return true;
    }
    if (verdict === 'unknown') {
      if (reason === 'ENOENT') {
        // Not a storage failure: the file is gone. Something removed it
        // between the directory listing and the open — retention, most
        // likely. Asking again every pass for a file that no longer exists is
        // how the log filled with thousands of identical lines, so it is
        // remembered as unusable and forgotten as seen.
        this.usable.set(seg.path, false);
        this.seen.delete(seg.path);
        this.forgetNames();
        return false;
      }
      // Storage said no. Not a verdict on the file, and emphatically not a
      // reason to delete it — nothing is cached either, so it is asked again
      // once the disk is answering.
      this.opts.log.debug(
        `[rec:${this.opts.cameraId}] could not read ${path.basename(seg.path)} ` +
          `(${reason}); leaving it alone`,
      );
      return false;
    }

    // The open segment is legitimately incomplete and must never be touched.
    // Both callers filter on this already; it is repeated here because the
    // cost of the filter being removed one day is deleting live footage.
    if (!seg.finalised) {
      this.usable.set(seg.path, false);
      return false;
    }

    try {
      await unlink(seg.path);
      this.discarded++;
      this.seen.delete(seg.path);
      this.forgetNames();
    } catch (err) {
      this.opts.log.debug(
        `[rec:${this.opts.cameraId}] could not remove ${path.basename(seg.path)}: ` +
          `${(err as Error).message}`,
      );
      this.usable.set(seg.path, false);
    }
    return false;
  }

  async deleteClip(eventId: string): Promise<void> {
    await rm(path.join(this.clipDir, `${eventId}.mp4`), { force: true });
  }

  get paths(): { segments: string; clips: string } {
    return { segments: this.segmentDir, clips: this.clipDir };
  }
}

/** A clip shorter than this is not footage of anything, whatever the box
 *  structure says. One frame is what you get when the window starts near the
 *  end of the last finalised segment and the rest is still being written. */
/** How long the startup sweep for unfinished segments may spend reading the
 *  disk before it leaves the rest for next time. */
const SWEEP_BUDGET_MS = 30_000;

const MIN_CLIP_SECONDS = 1;

/** How often to re-check whether the segment holding an event's tail has been
 *  closed. Cheap — a readdir and a stat per segment — so often enough that a
 *  clip appears promptly, not so often that it is noise. */
const CLIP_POLL_MS = 2_000;

/** How long a directory listing is reused. Shorter than one clip poll, so no
 *  caller ever waits an extra round for a segment it could have seen. */
const NAMES_TTL_MS = 1_000;

/** How long the retention sweep may run before giving the event loop a turn.
 *  Short enough that an HTTP request never waits noticeably on it. */
const SWEEP_SLICE_MS = 20;

/**
 * How long to wait for an open segment to close before cutting anyway.
 *
 * A generous multiple of the configured length, because the real length is
 * some unknown multiple of it — whatever the keyframe interval forces. The
 * floor keeps short settings from giving up before the first segment has even
 * had a chance to close; the ceiling stops a pathological setting from leaving
 * a clip pending for an hour.
 */
export function clipWaitMs(segmentSeconds: number): number {
  return Math.min(600_000, Math.max(60_000, segmentSeconds * 1000 * 8));
}

/**
 * Can the footage for this window be read yet?
 *
 * - `ready`: every segment the window needs is closed on disk.
 * - `pending`: part of the window is inside the segment ffmpeg has open, so
 *   waiting will fix it.
 * - `absent`: nothing was recorded for that time, so waiting will not.
 *
 * The open segment's `endsAt` is a guess and is deliberately ignored here: it
 * is still growing, so for readiness purposes it extends to now. If it started
 * before the window ends, the window's tail is inside it.
 */
export function clipReadiness(
  segments: Segment[],
  from: number,
  to: number,
): 'ready' | 'pending' | 'absent' {
  const open = segments.find((seg) => !seg.finalised);
  if (open && open.startedAt <= to) return 'pending';
  const covering = segments.filter(
    (seg) => seg.finalised && notEmpty(seg) && seg.startedAt <= to && seg.endsAt >= from,
  );
  return covering.length ? 'ready' : 'absent';
}

/**
 * Is this segment anything other than a known-empty file?
 *
 * An unknown size means nobody has looked, which is the normal state of a
 * plain listing — not a reason to treat a segment as having no footage. Only a
 * size that was looked up and came back zero disqualifies one.
 */
function notEmpty(seg: Segment): boolean {
  return seg.size === undefined || seg.size > 0;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sort segments oldest-first and work out where each one's footage ends.
 *
 * A segment's end is the next segment's start. Only the newest has to be
 * guessed at, from the configured length, and it is the one marked unfinalised
 * so nothing reads it anyway.
 */
/** A segment's start time from its name. The caller has already checked the
 *  name matches, so an unparseable one here is a bug, not bad input. */
function startOf(name: string): number {
  return parseSegmentName(name) ?? 0;
}

export function withSegmentBounds(
  found: Array<{ path: string; startedAt: number; size?: number }>,
  fallbackMs: number,
): Segment[] {
  const sorted = [...found].sort((a, b) => a.startedAt - b.startedAt);
  return sorted.map((seg, i) => {
    const next = sorted[i + 1];
    return {
      ...seg,
      endsAt: next ? next.startedAt : seg.startedAt + fallbackMs,
      finalised: next !== undefined,
    };
  });
}

/**
 * Duration in seconds, read from the mp4's mvhd box, or null if unreadable.
 *
 * Avoids spawning ffprobe, which is not guaranteed to sit beside the ffmpeg
 * binary the user configured.
 */
export async function mp4DurationSeconds(file: string): Promise<number | null> {
  let handle;
  try {
    handle = await open(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);

    // Walk top-level boxes for moov, then its children for mvhd.
    let offset = 0;
    while (offset + 8 <= bytesRead) {
      const size = buf.readUInt32BE(offset);
      const type = buf.toString('latin1', offset + 4, offset + 8);
      if (type === 'moov') {
        let inner = offset + 8;
        const end = Math.min(offset + size, bytesRead);
        while (inner + 8 <= end) {
          const childSize = buf.readUInt32BE(inner);
          const childType = buf.toString('latin1', inner + 4, inner + 8);
          if (childType === 'mvhd') {
            const version = buf.readUInt8(inner + 8);
            // version 0 uses 32-bit times, version 1 uses 64-bit.
            const base = inner + 12;
            if (version === 1) {
              const timescale = buf.readUInt32BE(base + 16);
              const duration = Number(buf.readBigUInt64BE(base + 20));
              return timescale > 0 ? duration / timescale : null;
            }
            const timescale = buf.readUInt32BE(base + 8);
            const duration = buf.readUInt32BE(base + 12);
            return timescale > 0 ? duration / timescale : null;
          }
          if (childSize < 8) return null;
          inner += childSize;
        }
        return null;
      }
      if (size < 8) return null;
      offset += size;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

/**
 * Is this mp4 complete — a moov atom present, and the box chain reaching
 * exactly the end of the file?
 *
 * `finalised` says a later segment exists, which is normally proof ffmpeg
 * closed this one. It is not proof when ffmpeg was killed: the mp4 muxer
 * writes moov last, so an interrupted segment is permanently unreadable
 * however plausible its size looks. Every crash and every restart leaves
 * exactly one such file, and a single one at the head of a concat list makes
 * the demuxer yield no packets at all — which silently emptied clips that had
 * seven perfectly good segments behind it.
 *
 * Walks the top-level boxes by seeking rather than buffering, because moov is
 * at the end of a segment ffmpeg wrote without faststart, so there is no
 * prefix of the file that settles the question.
 *
 * Three answers, not two, because one caller deletes what this condemns.
 * "I read the file and it is cut off" and "I could not read the file" look
 * identical from a boolean, and they are opposites: footage on a NAS that has
 * gone away reads exactly like footage ffmpeg never finished. Only a verdict
 * reached by actually reading the box chain is allowed to be acted on.
 */
export type Mp4Verdict = 'complete' | 'truncated' | 'unknown';

/**
 * The verdict, and — when there isn't one — why not.
 *
 * `unknown` used to be the whole answer, and the log line it produced said
 * only "could not read X.mp4; leaving it alone". On the Pi that line appeared
 * thousands of times over, and it was impossible to tell from it whether the
 * share had gone away, the file had been deleted underneath us, or the process
 * had run out of file descriptors — three problems with nothing in common
 * except that this code cannot read a file. The reason costs one string.
 */
export interface Mp4Examination {
  verdict: Mp4Verdict;
  /** errno code where there is one (ENOENT, EMFILE, ETIMEDOUT…), else the
   *  message. Only set when the verdict is `unknown`. */
  reason?: string;
}

function whyNot(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code ?? (err as Error | undefined)?.message ?? 'no reason given';
}

export async function examineMp4(file: string): Promise<Mp4Examination> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (err) {
    // Could not even open it. Says nothing about the file: a NAS that
    // unmounted answers exactly this way for footage that is perfectly fine.
    return { verdict: 'unknown', reason: whyNot(err) };
  }
  try {
    const { size: fileSize } = await handle.stat();
    const header = Buffer.alloc(16);
    let offset = 0;
    let sawMoov = false;
    while (offset + 8 <= fileSize) {
      const { bytesRead } = await handle.read(header, 0, 16, offset);
      if (bytesRead < 8) return { verdict: 'truncated' };
      const type = header.toString('latin1', 4, 8);
      if (type === 'moov') sawMoov = true;
      let boxSize = header.readUInt32BE(0);
      if (boxSize === 1) {
        // A 32-bit size of 1 means the real size is the 64-bit field that
        // follows the type.
        if (bytesRead < 16) return { verdict: 'truncated' };
        boxSize = Number(header.readBigUInt64BE(8));
      } else if (boxSize === 0) {
        // Legal only for the last box, and means "to the end of the file".
        return { verdict: sawMoov ? 'complete' : 'truncated' };
      }
      if (boxSize < 8) return { verdict: 'truncated' };
      offset += boxSize;
    }
    // Landing exactly on the end means no box claimed more bytes than exist,
    // which is what being cut off mid-write looks like.
    return { verdict: sawMoov && offset === fileSize ? 'complete' : 'truncated' };
  } catch (err) {
    // A read that failed partway is a storage problem, not a verdict.
    return { verdict: 'unknown', reason: whyNot(err) };
  } finally {
    await handle?.close();
  }
}

export async function inspectMp4(file: string): Promise<Mp4Verdict> {
  return (await examineMp4(file)).verdict;
}

export async function mp4IsComplete(file: string): Promise<boolean> {
  return (await inspectMp4(file)) === 'complete';
}

/**
 * Does this mp4 contain actual media samples?
 *
 * Checks for an `mdat` box carrying more than a token payload. An mp4 with no
 * frames still has ftyp and moov boxes and looks superficially fine — the one
 * this caught was 261 bytes — so size alone is a crude test and the box
 * structure is the honest one. Reads only the start of the file: `mdat` is
 * within the first few boxes for anything ffmpeg writes.
 */
export async function mp4HasSamples(file: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    let offset = 0;
    while (offset + 8 <= bytesRead) {
      const size = buf.readUInt32BE(offset);
      const type = buf.toString('latin1', offset + 4, offset + 8);
      if (type === 'mdat') {
        // A 64-bit size is signalled by a 32-bit size of 1, and means the box
        // is enormous, which is emphatically not empty.
        if (size === 1) return true;
        return size > 1024;
      }
      if (size < 8) return false; // Malformed; treat as unusable.
      offset += size;
    }
    return false;
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

/** Parse ffmpeg's strftime segment name back into epoch ms (local time, which
 *  is what strftime wrote). */
export function parseSegmentName(name: string): number | null {
  const m = SEGMENT_NAME_RE.exec(name);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const date = new Date(
    Number(y), Number(mo) - 1, Number(d),
    Number(h), Number(mi), Number(s),
  );
  const time = date.getTime();
  return Number.isFinite(time) ? time : null;
}

function runToCompletion(bin: string, args: string[], log: Logger): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const errors: Buffer[] = [];
    child.stderr.on('data', (c: Buffer) => errors.push(c));
    child.on('error', (err) => {
      log.warn(`ffmpeg spawn failed: ${err.message}`);
      resolve(false);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        log.warn(`ffmpeg exited ${code}: ${Buffer.concat(errors).toString('utf8').trim()}`);
      }
      resolve(code === 0);
    });
  });
}
