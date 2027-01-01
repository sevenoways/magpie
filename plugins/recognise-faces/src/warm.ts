import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { redactSecrets } from '@magpie/pipeline';
import type { StreamSpec } from '@magpie/sdk';

/**
 * Keeping a recent full-resolution frame, so one is already in hand.
 *
 * The face path used to go and fetch a frame from the camera when an event
 * arrived. Measured on a Reolink main stream, that took about seven seconds:
 * an RTSP connect, then a wait for the next keyframe of a 5120x1920 stream.
 * By then the person had walked on. The crops were geometrically perfect and
 * held tarmac, and the log said `0 face(s)` with nothing to suggest the
 * picture was from a different moment — which is the worst kind of bug, and
 * cost three releases of checking arithmetic that was never wrong.
 *
 * So the connection is held open instead and the newest frames are kept. An
 * event then picks the frame nearest its own timestamp out of memory, which
 * is not merely faster: it can reach *backwards*, to a frame from before the
 * event was announced. Detection itself runs a few seconds behind the camera,
 * so the moment worth looking at has usually already gone past by the time
 * anyone asks for it.
 */

/** One kept frame: JPEG bytes, and when they reached us. */
export interface WarmFrame {
  /** Host clock, as the frame left ffmpeg. */
  at: number;
  jpeg: Buffer;
}

/**
 * Cut concatenated JPEGs out of a stream of bytes.
 *
 * `image2pipe` writes one JPEG after another with nothing in between, so the
 * boundary has to be found in the data. End-of-image is the marker to look
 * for rather than start-of-image: splitting on the *next* frame's start would
 * hold every frame back until its successor arrived, which on a stream of
 * keyframes means a delay of a whole GOP — reintroducing, in a smaller way,
 * the very staleness this exists to remove.
 *
 * FFD9 cannot occur inside entropy-coded data: a literal FF there is always
 * stuffed as FF00, and the only other markers permitted mid-scan are the
 * restarts FFD0-FFD7. ffmpeg's mjpeg encoder writes no EXIF thumbnail, so
 * there is no embedded image to contain a second end marker either.
 *
 * Pure, so the framing can be tested without a camera. Getting it wrong
 * yields truncated JPEGs that ffmpeg rejects one at a time, which looks
 * exactly like a flaky camera.
 */
export function splitJpegs(buf: Buffer): { frames: Buffer[]; rest: Bytes } {
  const frames: Buffer[] = [];
  let from = 0;
  for (;;) {
    const end = buf.indexOf(EOI, from);
    if (end === -1) break;
    const frame = buf.subarray(from, end + EOI.length);
    // A fragment that does not begin with the start marker is debris from a
    // restart or a partial write, and is dropped rather than handed on.
    if (frame.length > EOI.length && frame[0] === 0xff && frame[1] === 0xd8) frames.push(frame);
    from = end + EOI.length;
  }
  return { frames, rest: buf.subarray(from) };
}

const EOI = Buffer.from([0xff, 0xd9]);

/** A Buffer however it was made: slicing and concatenating one does not
 *  promise the unshared backing store the bare `Buffer` type asks for. */
type Bytes = Buffer<ArrayBufferLike>;

/**
 * How many frames to keep, and for how long.
 *
 * These bound memory on a Raspberry Pi more than they bound time. A keyframe
 * of a 5120x1920 stream is most of a megabyte, and this runs per camera
 * beside Home Assistant, so the count is what matters.
 *
 * Six and thirty seconds were chosen for a four-gigabyte Raspberry Pi and a
 * guessed four-second GOP. Both were wrong by 2.11.0. The box has sixteen
 * gigabytes and Magpie uses under two, and this installation's camera turned
 * out to have a far longer keyframe interval than four seconds: a real walk
 * past the drive on 1 Jan 2027 had *one* frame to search, because the six
 * held spanned well over the thirty seconds `keepRecent` would keep.
 *
 * So the cap is now the thing that bounds memory and the window is wide
 * enough that a long GOP does not empty it. Sixteen held JPEGs per camera is
 * a few tens of megabytes, which the old budget could not afford and this
 * one does not notice.
 *
 * Note for the camera rather than the code: a shorter I-frame interval on
 * the Reolink is worth more than any of this, because no amount of holding
 * invents keyframes the camera never sent.
 */
export const KEEP_FRAMES = 16;
export const KEEP_MS = 90_000;

/** Longest a frame may be from the moment asked for and still be used. */
export const NEAREST_MS = 6_000;

/**
 * How far either side of the moment a face hunt may reach.
 *
 * Wider than NEAREST_MS, and lopsided, because the two jobs want different
 * things. Picking the event's picture wants the frame nearest the moment and
 * would rather fall back than show one from half a minute away. Hunting for
 * a face wants every frame the person could be in, and is free to discard
 * the ones they are not: each candidate is handed to the detector, which
 * says whether there is anybody there.
 *
 * Lopsided because the event is late news. The camera decides a person is
 * there, then says so, and the frames worth searching are the ones from
 * before it spoke. Reaching forward past a few seconds mostly buys frames of
 * the drive after they have gone.
 *
 * Twenty seconds back was the span of six keyframes at a four-second GOP,
 * which was the point: until this existed the reach was six seconds, so
 * three of the six frames held could never be looked at. Raising the number
 * of frames examined in 2.4.0 changed nothing for exactly that reason — the
 * limit was never what was binding.
 *
 * Widened to forty-five in 2.11.0, for a camera whose keyframes turned out
 * to be tens of seconds apart rather than four: twenty seconds back held a
 * single frame. Reaching further is safe by the design above — every
 * candidate is put to the detector, and a frame of the empty drive from
 * forty seconds ago is discarded for having nobody in it, not believed.
 */
export const SEARCH_BEFORE_MS = 45_000;
export const SEARCH_AFTER_MS = 6_000;

/** How far either side of a moment to look. */
export interface Reach {
  beforeMs: number;
  afterMs: number;
}

const SEARCH_REACH: Reach = { beforeMs: SEARCH_BEFORE_MS, afterMs: SEARCH_AFTER_MS };

/**
 * How long to wait before restarting a reader that stopped.
 *
 * A camera that is off, or a URL that is wrong, should not become a spawn
 * loop: this is a long-lived connection whose failure is not urgent, because
 * the direct grab is still there as a fallback. Backs off to a minute.
 */
const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;

/**
 * How long a reader may produce nothing before it is assumed stuck.
 *
 * A camera that refuses the connection exits and is retried. A camera that
 * accepts it and then sends nothing does neither: ffmpeg sits there, no
 * frames arrive, nothing fails, and the fallback quietly carries every event
 * for as long as the process lives. One of this installation's two channels
 * has been in exactly that state. Generous, because a long keyframe interval
 * is not a fault — this is for silence, not for slowness.
 */
const STALL_MS = 90_000;

/**
 * The frame closest to a moment, or nothing if the closest is still too far.
 *
 * Pure, because this is where the whole fix lives and it has two ways to be
 * quietly wrong: preferring the newest frame reintroduces the staleness that
 * caused the bug, and dropping the `withinMs` check would hand back a frame
 * from minutes ago as though it were the moment asked for. Neither shows up
 * in a log — both just produce crops of empty tarmac.
 */
export function nearestFrame(
  frames: readonly WarmFrame[],
  atMs: number,
  withinMs: number,
): WarmFrame | undefined {
  let best: WarmFrame | undefined;
  let bestGap = Infinity;
  for (const frame of frames) {
    const gap = Math.abs(frame.at - atMs);
    if (gap < bestGap) {
      best = frame;
      bestGap = gap;
    }
  }
  return best && bestGap <= withinMs ? best : undefined;
}

/**
 * The frames near a moment, closest first.
 *
 * One frame is too thin a basis. Only keyframes are kept, so "nearest" can
 * be a second or two either side of the moment, and a walk past the drive
 * is caught in one of those and not the other. The first real test of the
 * camera-triggered path picked a frame from five seconds before the event,
 * with nobody in it at all, and the detector — asked where the person was
 * in a picture containing no person — obligingly pointed at some tarmac.
 *
 * Handing back several lets the caller ask the detector which of them
 * actually has somebody in it, and believe none of them if none does.
 */
export function nearestFrames(
  frames: readonly WarmFrame[],
  atMs: number,
  reach: Reach,
  limit: number,
): WarmFrame[] {
  return frames
    .filter((frame) => frame.at >= atMs - reach.beforeMs && frame.at <= atMs + reach.afterMs)
    .sort((a, b) => Math.abs(a.at - atMs) - Math.abs(b.at - atMs))
    .slice(0, limit);
}

/**
 * The frames worth keeping, oldest first.
 *
 * Always leaves one behind however old it is: a camera with a long keyframe
 * interval, or one that has gone quiet, is better served by a stale frame
 * the log can report the age of than by nothing at all, which falls back to
 * a fetch that is staler still.
 */
export function keepRecent(frames: readonly WarmFrame[], now: number): WarmFrame[] {
  const kept = frames.slice(Math.max(0, frames.length - KEEP_FRAMES));
  while (kept.length > 1 && now - kept[0]!.at > KEEP_MS) kept.shift();
  return kept;
}

/**
 * One held-open connection to one camera stream.
 *
 * Only keyframes are decoded (`-skip_frame nokey`). That is the whole reason
 * this is affordable: a full decode of a 10-megapixel stream at 15fps would
 * be out of the question on this hardware, while one keyframe every few
 * seconds is a few percent of a core. The JPEG re-encode is kept cheap for
 * the same reason, and the quality only has to survive a crop around a head.
 */
export class WarmStream {
  private child?: ChildProcessWithoutNullStreams;
  private pending: Bytes = Buffer.alloc(0);
  private frames: WarmFrame[] = [];
  private retry = RETRY_MS;
  private timer?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly opts: {
      ffmpegPath: string;
      url: string;
      transport?: 'tcp' | 'udp';
      /** Told about trouble, not about every frame. */
      onProblem?: (why: string) => void;
    },
  ) {}

  /** Frames currently held, oldest first. Exposed for logging and tests. */
  get held(): readonly WarmFrame[] {
    return this.frames;
  }

  get running(): boolean {
    return this.child !== undefined;
  }

  start(): void {
    this.stopped = false;
    if (this.child) return;
    const isRtsp = this.opts.url.startsWith('rtsp');
    const child = spawn(this.opts.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      ...(isRtsp ? ['-rtsp_transport', this.opts.transport ?? 'tcp'] : []),
      // An input option: it tells the decoder to throw non-keyframes away
      // before decoding them, which is where the saving is.
      '-skip_frame', 'nokey',
      '-i', this.opts.url,
      '-an', '-sn', '-dn',
      // Without this ffmpeg pads the output back up to the stream's declared
      // frame rate by repeating frames, which would be fifteen copies of
      // every keyframe.
      '-fps_mode', 'passthrough',
      '-q:v', '5',
      '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
    ]);
    this.child = child;
    this.watch();

    child.stdout.on('data', (chunk: Buffer) => this.take(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      const why = redactSecrets(chunk.toString('utf8').trim());
      if (why) this.opts.onProblem?.(why);
    });
    child.on('error', (err) => {
      this.opts.onProblem?.(redactSecrets(err.message));
      this.ended(child);
    });
    child.on('close', () => this.ended(child));
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = undefined;
    const child = this.child;
    this.child = undefined;
    child?.kill('SIGKILL');
    this.frames = [];
    this.pending = Buffer.alloc(0);
  }

  /**
   * The held frame closest to a moment, if one is close enough.
   *
   * Closest rather than newest, because the moment asked for is in the past:
   * an event is announced after detection has run on a frame that the camera
   * sent some seconds earlier. The newest frame is the wrong one to hand back
   * for exactly the reason the direct grab was.
   */
  nearest(atMs: number, withinMs = NEAREST_MS): WarmFrame | undefined {
    return nearestFrame(this.frames, atMs, withinMs);
  }

  /** The frames near a moment, closest first. */
  nearestMany(atMs: number, limit: number, reach: Reach = SEARCH_REACH): WarmFrame[] {
    return nearestFrames(this.frames, atMs, reach, limit);
  }

  private take(chunk: Buffer): void {
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    const { frames, rest } = splitJpegs(this.pending);
    this.pending = rest;
    if (frames.length === 0) return;
    // A connection that produced a frame is a working connection, whatever
    // it did before.
    this.retry = RETRY_MS;
    this.watch();
    const at = Date.now();
    for (const jpeg of frames) this.frames.push({ at, jpeg });
    this.prune(at);
  }

  private prune(now: number): void {
    this.frames = keepRecent(this.frames, now);
  }

  /**
   * Restart the reader if it goes silent.
   *
   * Re-armed by every frame, so a working connection never trips it. Killing
   * the child is enough to restart: `close` runs the ordinary retry path.
   */
  private watch(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.opts.onProblem?.(`no frame in ${STALL_MS / 1000}s, reconnecting`);
      this.child?.kill('SIGKILL');
    }, STALL_MS);
    this.watchdog.unref?.();
  }

  private ended(child: ChildProcessWithoutNullStreams): void {
    if (this.child !== child) return;
    this.child = undefined;
    this.pending = Buffer.alloc(0);
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = undefined;
    if (this.stopped) return;
    this.timer = setTimeout(() => this.start(), this.retry);
    // Unref so a reader waiting to retry never holds the process open.
    this.timer.unref?.();
    this.retry = Math.min(this.retry * 2, RETRY_MAX_MS);
  }
}

/**
 * The warm readers, one per camera.
 *
 * Keyed by camera rather than by URL so that a camera whose stream details
 * change is replaced rather than quietly run twice.
 */
export class WarmFrames {
  private readers = new Map<string, { url: string; stream: WarmStream }>();

  constructor(
    private readonly opts: {
      ffmpegPath: string;
      onProblem?: (cameraId: string, why: string) => void;
    },
  ) {}

  /** Start a reader for this camera, or leave the running one alone. */
  ensure(cameraId: string, spec: StreamSpec): void {
    const existing = this.readers.get(cameraId);
    if (existing) {
      if (existing.url === spec.url) return;
      existing.stream.stop();
    }
    const stream = new WarmStream({
      ffmpegPath: this.opts.ffmpegPath,
      url: spec.url,
      transport: spec.transport,
      onProblem: (why) => this.opts.onProblem?.(cameraId, why),
    });
    this.readers.set(cameraId, { url: spec.url, stream });
    stream.start();
  }

  nearest(cameraId: string, atMs: number, withinMs?: number): WarmFrame | undefined {
    return this.readers.get(cameraId)?.stream.nearest(atMs, withinMs);
  }

  nearestMany(cameraId: string, atMs: number, limit: number, reach?: Reach): WarmFrame[] {
    return this.readers.get(cameraId)?.stream.nearestMany(atMs, limit, reach) ?? [];
  }

  /** How many frames are held for a camera. For the log, not for logic. */
  heldFor(cameraId: string): number {
    return this.readers.get(cameraId)?.stream.held.length ?? 0;
  }

  get cameras(): string[] {
    return [...this.readers.keys()];
  }

  stopAll(): void {
    for (const { stream } of this.readers.values()) stream.stop();
    this.readers.clear();
  }
}
