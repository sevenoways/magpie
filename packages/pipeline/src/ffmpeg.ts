import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';
import type { Logger } from '@magpie/sdk';

/** ffmpeg with stdin closed and both output streams piped. Spelling this out
 *  keeps the `stdio` array and the child's type from drifting apart. */
type ReadOnlyChild = ChildProcessByStdio<null, Readable, Readable>;

export interface FfmpegOptions {
  ffmpegPath: string;
  args: string[];
  log: Logger;
  scope: string;
  /** Restart automatically if the process exits. Cameras drop constantly, so
   *  this defaults on. */
  respawn?: boolean;
  /** Milliseconds to wait before the first respawn. Backs off on repeated
   *  failure so an unreachable camera does not spin in a tight loop. */
  respawnDelayMs?: number;
}

const MAX_BACKOFF_MS = 30_000;
const STDERR_TAIL_LINES = 20;

/**
 * A supervised ffmpeg process.
 *
 * Cameras go offline, networks blip, and ffmpeg exits. Every long-lived ffmpeg
 * in Magpie goes through here so recovery behaviour is written once and the
 * backoff cannot be forgotten at a call site.
 */
export class SupervisedFfmpeg extends EventEmitter {
  private child?: ReadOnlyChild;
  private stopped = false;
  private failures = 0;
  private timer?: NodeJS.Timeout;
  /** stderr as a small ring buffer: on a crash we want the last few lines for
   *  the log, but a chatty ffmpeg must not grow unbounded. */
  private stderrTail: string[] = [];

  constructor(private readonly opts: FfmpegOptions) {
    super();
  }

  start(): void {
    if (this.stopped || this.child) return;
    const { ffmpegPath, args, log, scope } = this.opts;
    // Redacted, like the stderr tail below. ffmpeg's own error messages were
    // taught not to publish the camera's password; the command line that
    // produced them was not, and it prints the same URL verbatim. The INFO
    // line naming the stream redacts it, so the log carried both forms of the
    // same URL, one of them with the password in it.
    log.debug(redactSecrets(`[${scope}] ffmpeg ${args.join(' ')}`));

    let child: ReadOnlyChild;
    try {
      child = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      this.emit('error', err as Error);
      this.scheduleRespawn();
      return;
    }
    this.child = child;

    child.on('spawn', () => {
      log.debug(`[${scope}] ffmpeg started (pid ${child.pid})`);
      this.emit('spawn');
    });

    child.stdout.on('data', (chunk: Buffer) => this.emit('data', chunk));

    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail.push(chunk.toString('utf8'));
      if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
    });

    child.on('error', (err) => {
      log.warn(`[${scope}] ffmpeg process error: ${err.message}`);
      this.emit('error', err);
    });

    child.on('exit', (code) => {
      this.child = undefined;
      this.emit('exit', code);
      if (this.stopped) return;
      // Exit code 0 still means the stream ended, which for a live camera is a
      // failure we want to recover from.
      const tail = redactSecrets(
        this.stderrTail.join('').trim().split('\n').slice(-3).join(' | '),
      );
      log.warn(`[${scope}] ffmpeg exited (code ${code}). ${tail}`);
      this.stderrTail = [];
      this.scheduleRespawn();
    });
  }

  /**
   * Called once real output has been seen, to clear the backoff. Without this
   * a camera that recovers after a long outage would stay on a 30-second retry
   * delay for the rest of the process lifetime.
   */
  markHealthy(): void {
    this.failures = 0;
  }

  private scheduleRespawn(): void {
    if (this.stopped || this.opts.respawn === false) return;
    this.failures += 1;
    const base = this.opts.respawnDelayMs ?? 2_000;
    const delay = Math.min(base * 2 ** Math.min(this.failures - 1, 5), MAX_BACKOFF_MS);
    this.opts.log.debug(`[${this.opts.scope}] respawning in ${delay}ms (failure ${this.failures})`);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.start();
    }, delay);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    // SIGTERM lets ffmpeg flush and close the current segment cleanly. A hard
    // kill leaves a truncated, unplayable mp4 behind.
    child.kill('SIGTERM');
    setTimeout(() => {
      try {
        if (!child.killed) child.kill('SIGKILL');
      } catch {
        // Process already reaped.
      }
    }, 5_000).unref();
  }

  get running(): boolean {
    return !!this.child;
  }
}

/** RTSP read timeout in microseconds, applied so a silent camera fails fast
 *  instead of hanging the pipeline forever. */
const RTSP_TIMEOUT_US = '5000000';

/**
 * Input args shared by every pipeline that reads from a camera.
 *
 * `timeoutFlag` exists because this option was renamed: older ffmpeg wants
 * `-stimeout` on the RTSP demuxer, newer builds want `-timeout`. The running
 * binary is probed once at startup (see probeRtspTimeoutFlag) rather than
 * guessing, because getting it wrong is a hard failure on every camera.
 */
function inputArgs(opts: {
  url: string;
  transport?: 'tcp' | 'udp';
  timeoutFlag?: '-stimeout' | '-timeout' | null;
  hwaccel?: boolean;
}): string[] {
  const args = ['-hide_banner', '-loglevel', 'warning', '-nostdin'];
  if (opts.url.startsWith('rtsp')) {
    // TCP is slower to establish but survives packet loss far better, and most
    // consumer cameras are more stable on it.
    args.push('-rtsp_transport', opts.transport ?? 'tcp');
    if (opts.timeoutFlag) args.push(opts.timeoutFlag, RTSP_TIMEOUT_US);
  }
  if (isFileSource(opts.url)) {
    // A file source is for demos and testing, and without these two flags it
    // behaves nothing like a camera: ffmpeg reads it as fast as the disk
    // allows, so thirty seconds of video is consumed in well under a second
    // and the pipeline spends its life respawning. `-re` paces the read to the
    // clip's own frame rate and `-stream_loop -1` makes it endless, which
    // together give a stable fake camera.
    args.push('-re', '-stream_loop', '-1');
  }
  if (opts.hwaccel) args.push('-hwaccel', 'auto');
  return args;
}

/**
 * Whether a source is a local file rather than a network stream.
 *
 * Anything with a scheme we recognise as remote is a stream; a bare path, a
 * Windows drive letter or an explicit file:// URL is a file. Note that a
 * Windows path like `C:\clips\x.mp4` would otherwise look like it has a
 * scheme, which is why the drive-letter case is checked explicitly.
 */
export function isFileSource(url: string): boolean {
  if (/^file:\/\//i.test(url)) return true;
  if (/^[a-z]:[\\/]/i.test(url)) return true;
  return !/^[a-z][a-z0-9+.-]*:\/\//i.test(url);
}

/**
 * ffmpeg args for the detection pipeline.
 *
 * One decode serves both motion and inference: we ask for RGB24 at detection
 * resolution and derive luma for motion in-process. A second decode purely for
 * motion would double the CPU cost for no benefit.
 */
export function detectStreamArgs(opts: {
  url: string;
  width: number;
  height: number;
  fps: number;
  transport?: 'tcp' | 'udp';
  timeoutFlag?: '-stimeout' | '-timeout' | null;
  hwaccel?: boolean;
}): string[] {
  return [
    ...inputArgs(opts),
    '-i', opts.url,
    '-an', '-sn', '-dn',
    '-vf', `fps=${opts.fps},scale=${opts.width}:${opts.height}`,
    '-pix_fmt', 'rgb24',
    '-f', 'rawvideo',
    'pipe:1',
  ];
}

/**
 * ffmpeg args for continuous segmented recording.
 *
 * Stream copy, never re-encode: the camera already produced h264, and decoding
 * then re-encoding would burn significant CPU while making the picture worse.
 */
export function recordStreamArgs(opts: {
  url: string;
  outputPattern: string;
  segmentSeconds: number;
  transport?: 'tcp' | 'udp';
  timeoutFlag?: '-stimeout' | '-timeout' | null;
}): string[] {
  return [
    ...inputArgs(opts),
    '-i', opts.url,
    '-c', 'copy',
    '-f', 'segment',
    '-segment_time', String(opts.segmentSeconds),
    '-segment_format', 'mp4',
    // Each segment starts at t=0 so it plays standalone in a browser.
    '-reset_timestamps', '1',
    '-segment_format_options', 'movflags=+faststart',
    '-strftime', '1',
    opts.outputPattern,
  ];
}

/**
 * Probe which RTSP timeout flag this ffmpeg build accepts.
 *
 * Run once at startup. Returns null if neither is accepted, in which case we
 * simply omit the flag and rely on ffmpeg's own defaults.
 */
export async function probeRtspTimeoutFlag(
  ffmpegPath: string,
): Promise<'-stimeout' | '-timeout' | null> {
  const help = await runCapture(ffmpegPath, ['-hide_banner', '-h', 'demuxer=rtsp']);
  if (/\bstimeout\b/.test(help)) return '-stimeout';
  if (/\btimeout\b/.test(help)) return '-timeout';
  return null;
}

/** Run a short-lived ffmpeg and capture its combined output. */
function runCapture(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    let child: ReadOnlyChild;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve('');
      return;
    }
    child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (out += c.toString('utf8')));
    child.on('error', () => resolve(out));
    child.on('close', () => resolve(out));
  });
}

/**
 * Strip credentials out of text before it is logged.
 *
 * ffmpeg repeats the URL it was given in its own error messages, and an RTSP
 * URL carries the camera's password. Those messages go straight to the add-on
 * log — which is read in a browser, downloaded, and pasted into forum posts
 * and bug reports by people asking for help. A camera that could not connect
 * was therefore publishing its own password to whoever the owner asked for
 * support, in the very log they were told to send.
 *
 * Global, because a single line mentions the URL more than once.
 */
export function redactSecrets(text: string): string {
  return text.replace(/\/\/[^/\s@]*@/g, '//***:***@');
}

/** Report the ffmpeg version string, or null if the binary is unusable. */
export async function ffmpegVersion(ffmpegPath: string): Promise<string | null> {
  const out = await runCapture(ffmpegPath, ['-hide_banner', '-version']);
  const first = out.split('\n')[0]?.trim();
  return first && first.includes('ffmpeg version') ? first : null;
}

/**
 * Encode a raw RGB24 frame to JPEG by piping it through ffmpeg.
 *
 * Reusing the frame we already decoded means a snapshot costs no extra camera
 * connection and returns in milliseconds, rather than the second or more an
 * RTSP handshake takes.
 */
export function encodeJpeg(opts: {
  ffmpegPath: string;
  rgb: Buffer;
  width: number;
  height: number;
  quality?: number;
}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      opts.ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'rawvideo',
        '-pix_fmt', 'rgb24',
        '-s', `${opts.width}x${opts.height}`,
        '-i', 'pipe:0',
        '-frames:v', '1',
        '-q:v', String(opts.quality ?? 4),
        '-f', 'mjpeg',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => errors.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
      else reject(new Error(`jpeg encode failed (${code}): ${Buffer.concat(errors).toString('utf8')}`));
    });
    // ffmpeg can exit before consuming all of stdin; the close handler reports
    // the real error, so swallow the broken-pipe write failure here.
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.rgb);
  });
}
