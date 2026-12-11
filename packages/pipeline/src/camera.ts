import { EventEmitter } from 'node:events';
import type {
  CameraConfig,
  DetectConfig,
  DetectionEvent,
  Logger,
  MotionConfig,
  ObjectDetectionResult,
  ObjectDetector,
  RecordConfig,
  StreamSpec,
  Zone,
} from '@magpie/sdk';
import { FrameAssembler } from './frames.js';
import { MotionDetector, regionsIntersectZones } from './motion.js';
import { ObjectTracker } from './tracker.js';
import { LatestOnly } from './latest.js';
import { Recorder, type Segment } from './recorder.js';
import { SupervisedFfmpeg, detectStreamArgs, encodeJpeg } from './ffmpeg.js';

/** Resolution the detect pipeline decodes at.
 *
 *  640x360 is the sweet spot: enough pixels for a person at the far end of a
 *  driveway to survive the model's input downscale, cheap enough to run on
 *  many cameras at once. Going to 1080p for detection costs nine times the
 *  bandwidth and memory for no measurable accuracy gain, because the model
 *  resizes to its own input size anyway. */
const DETECT_WIDTH = 640;
const DETECT_HEIGHT = 360;

/** How often to tick the tracker when no frames are arriving, so open events
 *  still time out on a camera that went offline mid-event. */
const IDLE_TICK_MS = 1_000;

export interface CameraWorkerOptions {
  config: CameraConfig;
  streams: StreamSpec[];
  motion: MotionConfig;
  detect: DetectConfig;
  record: RecordConfig;
  dataDir: string;
  ffmpegPath: string;
  log: Logger;
  timeoutFlag?: '-stimeout' | '-timeout' | null;
  /** Resolved lazily so a detector plugin can load after cameras start. */
  getDetector: () => ObjectDetector | undefined;
}

export interface CameraStatus {
  id: string;
  name: string;
  status: 'online' | 'offline' | 'starting' | 'error';
  message?: string;
  motion: boolean;
  lastFrameAt?: number;
  framesReceived: number;
  detectionsRun: number;
  /** Frames dropped because inference was still busy. A persistently high
   *  number means the detector cannot keep up with maxFps. */
  framesDropped: number;
}

/**
 * Runs one camera end to end.
 *
 * The flow, and the reason it is arranged this way: decode a cheap substream
 * once, difference it to find motion for almost nothing, and only then spend
 * GPU time on inference. Recording runs on a completely separate stream-copy
 * process so that nothing in the detection path can ever cost you footage.
 */
export class CameraWorker extends EventEmitter {
  private detectFfmpeg?: SupervisedFfmpeg;
  private recorder?: Recorder;
  private assembler = new FrameAssembler(DETECT_WIDTH, DETECT_HEIGHT, 3);
  private motionDetector: MotionDetector;
  private tracker: ObjectTracker;

  private latestFrame?: Buffer;
  private latestFrameAt = 0;
  /**
   * Frames waiting to be looked at, of which only the newest ever is.
   *
   * Frames arrive on a pipe and are processed on the same thread that runs
   * inference, so whenever processing is slower than the camera, work piles
   * up — not here, but in ffmpeg, which blocks writing to a pipe nobody is
   * draining, stops reading RTSP, and fills its input buffer with frames
   * that are no longer current. Draining promptly and discarding all but the
   * newest is what keeps the picture live. See LatestOnly for the
   * measurements that led here.
   *
   * In the healthy case nothing is ever dropped: frames arrive slower than
   * they are processed, so each is taken before the next completes.
   */
  private readonly frames = new LatestOnly<Buffer>((frame) => {
    if (!this.stopped) this.onFrame(frame);
  });
  private motionActive = false;
  private lastDetectAt = 0;
  private inferenceBusy = false;
  /** Frames skipped because inference was still running, as distinct from
   *  those skipped to stay live. Both are reported as framesDropped. */
  private droppedByInference = 0;
  private idleTimer?: NodeJS.Timeout;
  private stopped = false;

  private status: CameraStatus;
  /** Open events, so a clip can be cut when each one ends. */
  private openEvents = new Map<string, DetectionEvent>();

  constructor(private readonly opts: CameraWorkerOptions) {
    super();
    this.motionDetector = new MotionDetector(DETECT_WIDTH, DETECT_HEIGHT, opts.motion);
    this.tracker = new ObjectTracker({
      cameraId: opts.config.id,
      zones: opts.config.zones ?? [],
    });
    this.status = {
      id: opts.config.id,
      name: opts.config.name,
      status: 'starting',
      motion: false,
      framesReceived: 0,
      detectionsRun: 0,
      framesDropped: 0,
    };
  }

  get id(): string {
    return this.opts.config.id;
  }

  getStatus(): CameraStatus {
    return { ...this.status };
  }

  get zones(): Zone[] {
    return this.opts.config.zones ?? [];
  }

  async start(): Promise<void> {
    const { log, config } = this.opts;
    const detectStream = pickStream(this.opts.streams, 'detect');
    const recordStream = pickStream(this.opts.streams, 'record');

    if (!detectStream) {
      this.setStatus('error', 'no stream available for detection');
      log.error(`[cam:${config.id}] no usable stream`);
      return;
    }

    log.info(`[cam:${config.id}] detect stream: ${redact(detectStream.url)}`);
    this.startDetectPipeline(detectStream);

    // Built whether or not recording is on, because the recorder is also the
    // only thing that knows how to prune. Turning recording off used to skip
    // construction entirely, which left every segment already on disk with
    // nothing to delete it: switching recording off stranded the footage
    // instead of letting it drain. Recorder.start() is the thing that checks
    // the flag, and it returns without spawning ffmpeg when it is off.
    if (recordStream) {
      log.info(
        this.opts.record.enabled
          ? `[cam:${config.id}] record stream: ${redact(recordStream.url)}`
          : `[cam:${config.id}] not recording; existing footage will still be pruned`,
      );
      this.recorder = new Recorder({
        cameraId: config.id,
        url: recordStream.url,
        dataDir: this.opts.dataDir,
        ffmpegPath: this.opts.ffmpegPath,
        config: this.opts.record,
        log,
        transport: recordStream.transport,
        timeoutFlag: this.opts.timeoutFlag,
        onSegment: (segment: Segment) => this.emit('segment', segment),
      });
      await this.recorder.start();
    }

    this.idleTimer = setInterval(() => this.tickTracker(), IDLE_TICK_MS);
    this.idleTimer.unref();
  }

  private startDetectPipeline(stream: StreamSpec): void {
    const args = detectStreamArgs({
      url: stream.url,
      width: DETECT_WIDTH,
      height: DETECT_HEIGHT,
      fps: this.opts.motion.fps,
      transport: stream.transport,
      timeoutFlag: this.opts.timeoutFlag,
    });

    const ffmpeg = new SupervisedFfmpeg({
      ffmpegPath: this.opts.ffmpegPath,
      args,
      log: this.opts.log,
      scope: `cam:${this.opts.config.id}`,
    });

    ffmpeg.on('data', (chunk: Buffer) => {
      for (const frame of this.assembler.push(chunk)) this.frames.offer(frame);
      this.status.framesDropped = this.droppedByInference + this.frames.droppedCount;
    });

    ffmpeg.on('exit', () => {
      // The view may have changed while we were disconnected, and a stale
      // background would read as whole-frame motion on reconnect.
      this.assembler.reset();
      this.motionDetector.reset();
      // The held frame points into the assembler's buffer and is from before
      // the disconnection either way.
      this.frames.clear();
      if (!this.stopped) this.setStatus('offline', 'stream ended');
    });

    ffmpeg.on('error', (err: Error) => this.setStatus('error', err.message));

    this.detectFfmpeg = ffmpeg;
    ffmpeg.start();
  }

  private onFrame(frame: Buffer): void {
    this.status.framesReceived++;
    this.latestFrameAt = Date.now();
    this.status.lastFrameAt = this.latestFrameAt;
    // The assembler hands out views into a shared buffer, so copy before
    // retaining this for snapshots.
    this.latestFrame = Buffer.from(frame);

    if (this.status.status !== 'online') {
      this.setStatus('online');
      this.detectFfmpeg?.markHealthy();
    }

    const result = this.motionDetector.process(frame);

    // Motion outside every configured zone is real but uninteresting: a car on
    // the road beyond the garden should not wake the detector.
    const zones = this.zones;
    const relevant = result.motion && regionsIntersectZones(result.regions, zones);

    if (relevant !== this.motionActive) {
      this.motionActive = relevant;
      this.status.motion = relevant;
      this.emit('motion', {
        cameraId: this.id,
        motion: relevant,
        magnitude: result.magnitude,
        regions: result.regions,
        at: this.latestFrameAt,
      });
    }

    void this.maybeDetect(frame, relevant);
  }

  /** Decide whether this frame earns inference, and if so run it. */
  private async maybeDetect(frame: Buffer, motion: boolean): Promise<void> {
    const cfg = this.opts.detect;
    if (!cfg.enabled) return;
    if (cfg.motionGated && !motion) {
      // Still tick the tracker so events close once movement stops.
      this.tickTracker();
      return;
    }

    const now = Date.now();
    const minInterval = 1000 / Math.max(0.1, cfg.maxFps);
    if (now - this.lastDetectAt < minInterval) return;

    // Drop the frame rather than queue it. Queueing would build an unbounded
    // backlog of stale frames and report detections from seconds ago, which is
    // worse than missing them.
    if (this.inferenceBusy) {
      this.droppedByInference += 1;
      this.status.framesDropped = this.droppedByInference + this.frames.droppedCount;
      return;
    }

    const detector = this.opts.getDetector();
    if (!detector) return;

    this.inferenceBusy = true;
    this.lastDetectAt = now;
    // Copy: inference is async and the assembler will reuse the buffer.
    const rgb = Buffer.from(frame);

    try {
      const raw = await detector.detect({
        rgb,
        width: DETECT_WIDTH,
        height: DETECT_HEIGHT,
        labels: cfg.labels,
      });
      this.status.detectionsRun++;
      const results = raw.filter(
        (r) => r.score >= cfg.minScore && (!cfg.labels.length || cfg.labels.includes(r.label)),
      );
      if (results.length) {
        this.emit('detections', { cameraId: this.id, results, at: Date.now() });
      }
      this.applyTracker(results);
    } catch (err) {
      this.opts.log.warn(`[cam:${this.id}] inference failed: ${(err as Error).message}`);
    } finally {
      this.inferenceBusy = false;
    }
  }

  /** Tick the tracker with no detections, to expire stale tracks. */
  private tickTracker(): void {
    if (this.stopped) return;
    this.applyTracker([]);
  }

  private applyTracker(results: ObjectDetectionResult[]): void {
    const { events } = this.tracker.update(results);
    for (const { event, kind } of events) {
      if (kind === 'new') {
        this.openEvents.set(event.id, event);
        this.emit('event', { event, kind });
        void this.captureSnapshot(event);
      } else if (kind === 'update') {
        this.openEvents.set(event.id, event);
        this.emit('event', { event, kind });
      } else {
        this.openEvents.delete(event.id);
        this.emit('event', { event, kind });
        void this.finaliseClip(event);
      }
    }
  }

  /** Save a still for the event as soon as it opens, so the UI and any
   *  notification have something to show immediately — long before the clip
   *  can be cut, which cannot happen until the event ends. */
  private async captureSnapshot(event: DetectionEvent): Promise<void> {
    const frame = this.latestFrame;
    if (!frame) return;
    try {
      const jpeg = await encodeJpeg({
        ffmpegPath: this.opts.ffmpegPath,
        rgb: frame,
        width: DETECT_WIDTH,
        height: DETECT_HEIGHT,
      });
      this.emit('snapshot', { eventId: event.id, cameraId: this.id, jpeg });
    } catch (err) {
      this.opts.log.debug(`[cam:${this.id}] snapshot failed: ${(err as Error).message}`);
    }
  }

  private async finaliseClip(event: DetectionEvent): Promise<void> {
    // A recorder now exists even when recording is off, so that retention
    // still has something that knows how to prune. It has no segments
    // though, so asking it for a clip produces one "no recorded segment
    // covers it" warning per event — which on a busy driveway is the whole
    // log. The flag, not the recorder's presence, is what says whether a
    // clip is a thing that can exist.
    if (!this.recorder || !this.opts.record.enabled) return;
    try {
      // The recorder does the waiting, because only it can tell when the
      // segment holding the event's last seconds has actually been closed.
      // Sleeping for segmentSeconds here was the old approach and it did not
      // work: the configured length is not the real one.
      const clip = await this.recorder.extractClipWhenReady({
        eventId: event.id,
        from: event.startedAt,
        to: event.endedAt ?? Date.now(),
        cancelled: () => this.stopped,
      });
      if (clip) this.emit('clip', { eventId: event.id, cameraId: this.id, path: clip });
    } catch (err) {
      this.opts.log.warn(`[cam:${this.id}] clip extraction failed: ${(err as Error).message}`);
    }
  }

  /** Current frame as JPEG, for the snapshot endpoint and HomeKit. */
  async takeSnapshot(): Promise<Buffer> {
    const frame = this.latestFrame;
    if (!frame) throw new Error(`camera ${this.id} has produced no frames yet`);
    return encodeJpeg({
      ffmpegPath: this.opts.ffmpegPath,
      rgb: frame,
      width: DETECT_WIDTH,
      height: DETECT_HEIGHT,
    });
  }

  /** Raw latest frame, for consumers that want pixels rather than JPEG. */
  getLatestFrame(): { rgb: Buffer; width: number; height: number; at: number } | undefined {
    if (!this.latestFrame) return undefined;
    return {
      rgb: this.latestFrame,
      width: DETECT_WIDTH,
      height: DETECT_HEIGHT,
      at: this.latestFrameAt,
    };
  }

  /**
   * Sizes of everything this worker keeps, for the memory line.
   *
   * Added while hunting a heap that grew 24 MB a minute with nothing in the
   * log to say what was in it. Counting is cheap; guessing was not.
   */
  debugCounts(): Record<string, number> {
    return {
      openEvents: this.openEvents.size,
      tracks: this.tracker.size,
      ...(this.recorder ? this.recorder.debugCounts() : {}),
    };
  }

  getRecorder(): Recorder | undefined {
    return this.recorder;
  }

  updateConfig(config: CameraConfig, motion: MotionConfig): void {
    this.opts.config.zones = config.zones ?? [];
    this.motionDetector.updateConfig(motion);
    this.tracker.updateZones(config.zones ?? []);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    // The handler checks `stopped` as well, but a held frame also points into
    // a buffer this worker is finished with.
    this.frames.clear();
    // Close any event still open, so nothing is left dangling in the database.
    for (const { event, kind } of this.tracker.flush().events) {
      this.emit('event', { event, kind });
    }
    this.detectFfmpeg?.stop();
    await this.recorder?.stop();
    this.setStatus('offline', 'stopped');
  }

  private setStatus(status: CameraStatus['status'], message?: string): void {
    this.status.status = status;
    this.status.message = message;
    this.emit('state', { cameraId: this.id, status, message, at: Date.now() });
  }
}

/** Choose a stream for a purpose, falling back sensibly.
 *
 *  A camera that only publishes one stream still has to work, so an explicit
 *  flag wins, then a name heuristic, then simply the first stream. */
function pickStream(streams: StreamSpec[], purpose: 'detect' | 'record'): StreamSpec | undefined {
  const flagged = streams.find((s) => (purpose === 'detect' ? s.detect : s.record));
  if (flagged) return flagged;
  const byName = streams.find((s) =>
    purpose === 'detect' ? /sub|low|second/i.test(s.name) : /main|high|primary/i.test(s.name),
  );
  if (byName) return byName;
  return streams[0];
}

/** Strip credentials before a URL reaches a log line. */
export function redact(url: string): string {
  // Global: one string can carry the URL more than once, and a single
  // unredacted copy is as bad as none.
  return url.replace(/\/\/[^/\s@]*@/g, '//***:***@');
}

