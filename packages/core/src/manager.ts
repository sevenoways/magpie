import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  DeviceInterface,
  type CameraConfig,
  type Logger,
  type ObjectDetector,
  type StreamSpec,
  type VideoCamera,
  type MagpieConfig,
} from '@magpie/sdk';
import { CameraWorker, type CameraStatus, redact } from '@magpie/pipeline';
import type { EventBus } from './bus.js';
import type { EventStore } from './store.js';
import type { PluginManager } from './plugins.js';
import { resolveCameraConfig } from './config.js';

/** Detectors that make their results up. Named rather than inferred: a
 *  plugin that fabricates data should have to say so. */
function isSynthetic(deviceId: string): boolean {
  return deviceId === 'detector-demo';
}

/** How often to run the retention sweep. Hourly is frequent enough to keep
 *  disk use bounded without re-walking every segment directory constantly. */
const RETENTION_INTERVAL_MS = 3_600_000;

/**
 * Owns the camera workers.
 *
 * Its one real responsibility is turning config plus whatever plugins happen
 * to be loaded into running pipelines, and keeping the database in step with
 * what those pipelines emit.
 */
export class CameraManager {
  private workers = new Map<string, CameraWorker>();
  private retentionTimer?: NodeJS.Timeout;
  private detector?: ObjectDetector;

  constructor(
    private readonly opts: {
      config: MagpieConfig;
      /** Only for telling the user where to put a camera. */
      configFile: string;
      bus: EventBus;
      store: EventStore;
      plugins: PluginManager;
      log: Logger;
      timeoutFlag?: '-stimeout' | '-timeout' | null;
    },
  ) {}

  async startAll(): Promise<void> {
    const { config, log } = this.opts;
    const enabled = config.cameras.filter((c) => c.enabled !== false);

    if (!enabled.length) {
      log.warn(`no cameras configured; add one to ${this.opts.configFile}`);
    }

    for (const camera of enabled) {
      try {
        await this.startCamera(camera);
      } catch (err) {
        log.error(`camera ${camera.id} failed to start: ${(err as Error).message}`);
        this.opts.bus.emit('camera.state', {
          cameraId: camera.id,
          status: 'error',
          message: (err as Error).message,
          at: Date.now(),
        });
      }
    }

    this.retentionTimer = setInterval(() => void this.runRetention(), RETENTION_INTERVAL_MS);
    this.retentionTimer.unref();
    // Run once shortly after startup so a restart on a full disk recovers
    // without waiting an hour.
    setTimeout(() => void this.runRetention(), 30_000).unref();
  }

  private async startCamera(camera: CameraConfig): Promise<void> {
    const { config, log, plugins } = this.opts;

    const provider = plugins.getDevice<VideoCamera>(camera.id);
    if (!provider || typeof provider.getStreams !== 'function') {
      throw new Error(
        `no plugin provides camera "${camera.id}". Is the camera-rtsp plugin built and enabled?`,
      );
    }

    const streams: StreamSpec[] = await provider.getStreams();
    if (!streams.length) throw new Error(`camera "${camera.id}" reported no streams`);

    const resolved = resolveCameraConfig(config, camera);
    const worker = new CameraWorker({
      config: camera,
      streams,
      motion: resolved.motion,
      detect: resolved.detect,
      record: resolved.record,
      dataDir: config.dataDir,
      ffmpegPath: config.ffmpegPath,
      log,
      timeoutFlag: this.opts.timeoutFlag,
      // Resolved lazily: a detector plugin may still be loading when cameras
      // start, and a camera must not fail because of that.
      getDetector: () => this.resolveDetector(),
    });

    this.wireWorker(worker, camera);
    this.workers.set(camera.id, worker);
    await worker.start();
    log.info(`camera ${camera.id} started (${streams.length} stream(s))`);
  }

  private wireWorker(worker: CameraWorker, camera: CameraConfig): void {
    const { bus, store, config, log } = this.opts;

    worker.on('state', (payload) => bus.emit('camera.state', payload));
    worker.on('motion', (payload) => bus.emit('camera.motion', payload));
    worker.on('detections', (payload) => bus.emit('detection.raw', payload));

    worker.on('event', ({ event, kind }) => {
      store.upsertEvent(event);
      if (kind === 'new') bus.emit('event.new', event);
      else if (kind === 'update') bus.emit('event.update', event);
      else bus.emit('event.end', event);
    });

    worker.on('snapshot', async ({ eventId, jpeg }) => {
      const dir = path.join(config.dataDir, 'snapshots', camera.id);
      const file = path.join(dir, `${eventId}.jpg`);
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(file, jpeg);
        store.setSnapshotPath(eventId, file);
      } catch (err) {
        log.warn(`could not save snapshot for ${eventId}: ${(err as Error).message}`);
      }
    });

    worker.on('clip', ({ eventId, path: clipPath }) => {
      store.setClipPath(eventId, clipPath);
      log.info(`clip ready for event ${eventId}`);
    });

    worker.on('segment', (segment) => {
      store.recordSegment({
        path: segment.path,
        cameraId: camera.id,
        startedAt: segment.startedAt,
        // Measured, not configured. The segment muxer cuts on keyframes, so
        // the configured length this used to record was routinely several
        // times short of the footage the file actually holds.
        duration: (segment.endsAt - segment.startedAt) / 1000,
        size: segment.size,
      });
      bus.emit('recording.segment', {
        cameraId: camera.id,
        path: segment.path,
        startedAt: segment.startedAt,
        duration: (segment.endsAt - segment.startedAt) / 1000,
      });
    });
  }

  /**
   * Find an object detector among the loaded plugins.
   *
   * Cached once found. If no plugin provides one, detection simply does not
   * happen and motion events still flow — a degraded but genuinely useful
   * system, rather than a dead one.
   */
  private resolveDetector(): ObjectDetector | undefined {
    if (this.detector) return this.detector;

    // Real detectors first.
    //
    // This used to take the first device advertising ObjectDetector, and
    // plugins register in directory order, so detect-demo — which fabricates
    // every detection — beat detect-onnx on a system that had both. The
    // dashboard filled with convincing events that never happened. A fallback
    // must never outrank the thing it is a fallback for.
    const candidates = this.opts.plugins
      .allDevices()
      .filter((d) => d.interfaces.includes(DeviceInterface.ObjectDetector))
      .sort((a, b) => Number(isSynthetic(a.id)) - Number(isSynthetic(b.id)));

    for (const candidate of candidates) {
      const live = this.opts.plugins.getDevice<ObjectDetector>(candidate.id);
      if (!live) continue;
      this.detector = live;
      if (isSynthetic(candidate.id)) {
        this.opts.log.warn(
          `object detector attached: ${candidate.id}, which invents its detections. ` +
            'Install a real one — npm run detector:install — or events will be fiction.',
        );
      } else {
        this.opts.log.info(`object detector attached: ${candidate.id}`);
      }
      return live;
    }

    return undefined;
  }

  /** Clear the cached detector, e.g. after a plugin reload. */
  invalidateDetector(): void {
    this.detector = undefined;
  }

  getWorker(cameraId: string): CameraWorker | undefined {
    return this.workers.get(cameraId);
  }

  getStatuses(): CameraStatus[] {
    return [...this.workers.values()].map((w) => w.getStatus());
  }

  /** Camera summaries for the API, including configured zones and whether a
   *  detector is active. */
  describeCameras(): Array<CameraStatus & { zones: string[]; streams: number }> {
    return [...this.workers.values()].map((worker) => ({
      ...worker.getStatus(),
      zones: worker.zones.map((z) => z.name),
      streams: 1,
    }));
  }

  /**
   * Delete footage and database rows that have outlived their retention.
   *
   * Two clocks, as configured: a short one for all footage and a long one for
   * footage overlapping an event. Event rows and their clips are pruned on the
   * longer clock so the timeline never shows an event whose video is gone.
   */
  /** Every worker's counts, flattened and summed, for the memory line. */
  debugCounts(): Record<string, number> {
    const total: Record<string, number> = {};
    for (const worker of this.workers.values()) {
      for (const [key, value] of Object.entries(worker.debugCounts())) {
        total[key] = (total[key] ?? 0) + value;
      }
    }
    return total;
  }

  async runRetention(): Promise<void> {
    const { config, store, log } = this.opts;
    const windows = store.eventWindows(
      config.record.preCapture + config.record.postCapture,
      config.record.retainEventDays,
    );

    for (const [cameraId, worker] of this.workers) {
      const recorder = worker.getRecorder();
      if (!recorder) continue;
      try {
        await recorder.enforceRetention(windows);
        const remaining = new Set((await recorder.listSegments()).map((s) => s.path));
        const pruned = store.pruneSegments(remaining, cameraId);
        if (pruned) log.debug(`pruned ${pruned} stale segment row(s) for ${cameraId}`);
      } catch (err) {
        log.warn(`retention failed for ${cameraId}: ${(err as Error).message}`);
      }
    }

    const expired = store.pruneEvents(config.record.retainEventDays);
    for (const event of expired) {
      // The clip belongs to the camera that recorded it, so ask that camera's
      // recorder rather than every one of them.
      await this.workers.get(event.cameraId)?.getRecorder()?.deleteClip(event.id);

      // The snapshot by its stored path.
      //
      // This used to try to remove the snapshots directory itself, without
      // recursion — which failed silently on a directory with anything in it,
      // so every expired event left its picture behind. A month of them adds
      // up to a directory nothing will ever clean.
      const snapshot = event.snapshotPath ?? path.join(config.dataDir, 'snapshots', event.cameraId, `${event.id}.jpg`);
      await rm(snapshot, { force: true }).catch(() => undefined);
    }
    if (expired.length) log.info(`retention removed ${expired.length} expired event(s)`);
  }

  async stopAll(): Promise<void> {
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    this.retentionTimer = undefined;
    await Promise.all([...this.workers.values()].map((w) => w.stop()));
    this.workers.clear();
  }

  /** Log the resolved stream URLs with credentials stripped, which is the
   *  single most useful line when a camera will not connect. */
  logStreams(streams: StreamSpec[], cameraId: string): void {
    for (const stream of streams) {
      this.opts.log.debug(`[${cameraId}] stream ${stream.name}: ${redact(stream.url)}`);
    }
  }
}
