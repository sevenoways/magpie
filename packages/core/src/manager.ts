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
/** How often to run the retention sweep. Hourly is ample for pruning event
 *  rows and the stills saved beside them. */
const RETENTION_INTERVAL_MS = 3_600_000;

/**
 * Owns the camera workers.
 *
 * Its one real responsibility is turning config plus whatever plugins happen
 * to be loaded into running pipelines, and keeping the database in step with
 * what those pipelines emit.
 */
export class CameraManager {
  private faceWired = false;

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
    const { config, log, bus, store } = this.opts;
    const enabled = config.cameras.filter((c) => c.enabled !== false);

    // A recognition lands seconds after the event it belongs to, and comes
    // from a plugin that cannot reach the store itself. Writing it here is
    // what lets the Events list say who was at the door rather than
    // "person". Wired once: startAll runs again on a config reload, and two
    // subscriptions would mean two writes of the same name.
    if (!this.faceWired) {
      this.faceWired = true;
      bus.on('face.recognised', ({ eventId, name, similarity }) => {
        try {
          store.setPerson(eventId, name, similarity);
        } catch (err) {
          log.warn(`could not record ${name} on ${eventId}: ${(err as Error).message}`);
        }
      });
    }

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

    const candidates = this.opts.plugins
      .allDevices()
      .filter((d) => d.interfaces.includes(DeviceInterface.ObjectDetector));

    for (const candidate of candidates) {
      const live = this.opts.plugins.getDevice<ObjectDetector>(candidate.id);
      if (!live) continue;
      this.detector = live;
      this.opts.log.info(`object detector attached: ${candidate.id}`);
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

  /** Delete event rows, and the stills saved with them, once they are past
   *  the retention window. Magpie keeps no footage, so this is all there is
   *  to prune. */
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

    const expired = store.pruneEvents(config.events.retainDays);
    for (const event of expired) {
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
