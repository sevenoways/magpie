import { spawn } from 'node:child_process';
import { mkdir, readdir, stat, unlink, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Logger, RecordConfig } from '@magpie/sdk';
import { SupervisedFfmpeg, recordStreamArgs } from './ffmpeg.js';

/** Segment filenames are written by ffmpeg's strftime and parsed back to get a
 *  start time. Keeping the timestamp in the name means segment discovery needs
 *  no sidecar index that could drift out of sync with what is on disk. */
const SEGMENT_PATTERN = '%Y%m%d-%H%M%S.mp4';
const SEGMENT_NAME_RE = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.mp4$/;

export interface Segment {
  path: string;
  startedAt: number;
  /** Bytes. Zero-length segments happen when ffmpeg is killed mid-write. */
  size: number;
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
 * Two ideas worth stealing from Frigate live here. First, record by stream copy
 * into short segments rather than holding one enormous file open: a crash costs
 * you ten seconds, not the day. Second, retain on two clocks — a short one for
 * everything and a long one for footage that overlaps a detection — so you can
 * keep a month of the moments that mattered without keeping a month of an empty
 * driveway.
 */
export class Recorder {
  private ffmpeg?: SupervisedFfmpeg;
  private readonly segmentDir: string;
  private readonly clipDir: string;
  private seen = new Set<string>();
  private scanTimer?: NodeJS.Timeout;

  constructor(private readonly opts: RecorderOptions) {
    this.segmentDir = path.join(opts.dataDir, 'recordings', opts.cameraId);
    this.clipDir = path.join(opts.dataDir, 'clips', opts.cameraId);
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

    // ffmpeg writes segments itself, so we poll the directory rather than
    // watch stdout. Polling is slightly crude but immune to the fs.watch
    // inconsistencies across platforms, and a few seconds of latency on
    // noticing a finished segment costs nothing.
    this.scanTimer = setInterval(() => void this.scanForNew(), 5_000);
    this.scanTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.scanTimer = undefined;
    this.ffmpeg?.stop();
    this.ffmpeg = undefined;
  }

  private async scanForNew(): Promise<void> {
    try {
      for (const seg of await this.listSegments()) {
        if (this.seen.has(seg.path)) continue;
        this.seen.add(seg.path);
        // Skip the segment currently being written: it is the newest and still
        // growing, and handing a partial file to a consumer would fail.
        this.opts.onSegment?.(seg);
      }
    } catch (err) {
      this.opts.log.debug(`[rec:${this.opts.cameraId}] scan failed: ${(err as Error).message}`);
    }
  }

  /** Every segment on disk for this camera, oldest first. */
  async listSegments(): Promise<Segment[]> {
    let names: string[];
    try {
      names = await readdir(this.segmentDir);
    } catch {
      return [];
    }
    const segments: Segment[] = [];
    for (const name of names) {
      const startedAt = parseSegmentName(name);
      if (startedAt === null) continue;
      const full = path.join(this.segmentDir, name);
      try {
        const info = await stat(full);
        segments.push({ path: full, startedAt, size: info.size });
      } catch {
        // Deleted between readdir and stat; ignore.
      }
    }
    return segments.sort((a, b) => a.startedAt - b.startedAt);
  }

  /**
   * Delete segments that have outlived their retention.
   *
   * `eventWindows` are time ranges that a detection event covers. A segment
   * overlapping one of those gets the long retention; everything else gets the
   * short one.
   */
  async enforceRetention(eventWindows: Array<{ from: number; to: number }>): Promise<number> {
    const { retainDays, retainEventDays, segmentSeconds } = this.opts.config;
    const now = Date.now();
    const plainCutoff = now - retainDays * 86_400_000;
    const eventCutoff = now - retainEventDays * 86_400_000;
    let deleted = 0;

    for (const seg of await this.listSegments()) {
      const segEnd = seg.startedAt + segmentSeconds * 1000;
      const overlapsEvent = eventWindows.some((w) => w.from <= segEnd && w.to >= seg.startedAt);
      const cutoff = overlapsEvent ? eventCutoff : plainCutoff;
      if (segEnd >= cutoff) continue;
      try {
        await unlink(seg.path);
        this.seen.delete(seg.path);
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
   * Build a single mp4 for an event by concatenating the segments it spans.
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
    const { preCapture, postCapture, segmentSeconds } = this.opts.config;
    const from = opts.from - preCapture * 1000;
    const to = opts.to + postCapture * 1000;

    const segments = (await this.listSegments()).filter((seg) => {
      const segEnd = seg.startedAt + segmentSeconds * 1000;
      return seg.startedAt <= to && segEnd >= from && seg.size > 0;
    });
    if (!segments.length) {
      this.opts.log.debug(`[rec:${this.opts.cameraId}] no segments cover event ${opts.eventId}`);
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

    // Offset of the requested start within the first segment, so the clip
    // begins at the right moment rather than at a segment boundary.
    const first = segments[0]!;
    const skip = Math.max(0, (from - first.startedAt) / 1000);
    const duration = Math.max(1, (to - from) / 1000);

    const ok = await runToCompletion(
      this.opts.ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'concat',
        '-safe', '0',
        '-i', listPath,
        '-ss', skip.toFixed(3),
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
    return output;
  }

  async deleteClip(eventId: string): Promise<void> {
    await rm(path.join(this.clipDir, `${eventId}.mp4`), { force: true });
  }

  get paths(): { segments: string; clips: string } {
    return { segments: this.segmentDir, clips: this.clipDir };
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
