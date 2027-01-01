import { mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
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
  private busWired = false;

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

  /**
   * Subscribe to the bus. Public and idempotent, because it has to happen
   * before the plugins load: a plugin that announces something as it
   * starts — the gallery saying who it holds, for one — would otherwise be
   * speaking into a room with nobody in it, and startAll runs later.
   */
  wireBus(): void {
    if (this.busWired) return;
    this.busWired = true;
    const { log, bus, store } = this.opts;

    // A recognition lands seconds after the event it belongs to, and comes
    // from a plugin that cannot reach the store itself. Writing it here is
    // what lets the Events list say who was at the door rather than
    // "person". Wired once: startAll runs again on a config reload, and two
    // subscriptions would mean two writes of the same name.

    // Write down every event, wherever it came from.
    //
    // upsertEvent used to be called in one place: the camera worker's own
    // handler, which was right while Magpie did its own detecting. 2.0.0
    // turned that off and left the camera's AI as the only source — and
    // that is a plugin, which emits straight onto the bus and never goes
    // near the worker. So from 2.0.0 until this was noticed, not one event
    // was written down. They fired, they notified, and they vanished; the
    // Events tab went on showing the last day Magpie detected for itself,
    // frozen, while the house was being told about people in real time.
    for (const name of ['event.new', 'event.update', 'event.end'] as const) {
      bus.on(name, (event) => {
        try {
          store.upsertEvent(event);
        } catch (err) {
          log.warn(`could not store event ${event.id}: ${(err as Error).message}`);
        }
      });
    }

    // And give it a picture. The worker saves one for events it raised
    // itself; an event from the camera's AI never passed through it, so
    // without this every row in the Events tab would be blank.
    bus.on('event.new', (event) => void this.captureSnapshot(event.id, event.cameraId));

    // A better picture than the one taken on arrival, from whichever
    // plugin had one. It overwrites deliberately: the live grab above is
    // a fallback for an event no plugin had a frame for, and where both
    // exist the held frame is the one with the person in it.
    bus.on('event.snapshot', ({ eventId, cameraId, jpeg, at }) => {
      // How far before the event the frame was taken, which is the whole
      // point of preferring it. Said in the log so that whether this path
      // is working can be read rather than guessed at from the picture.
      const started = store.getEvent(eventId)?.startedAt;
      const gap =
        started === undefined ? undefined : Math.round((at - started) / 100) / 10;
      const from =
        gap === undefined
          ? 'a held frame'
          : `the held frame ${gap >= 0 ? '+' : ''}${gap}s from the event`;
      void this.saveSnapshot(eventId, cameraId, jpeg, from);
    });

    bus.on('plate.read', ({ eventId, text, confidence, name }) => {
      try {
        store.setPlate(eventId, text, confidence, name);
      } catch (err) {
        log.warn(`could not record plate ${text} on ${eventId}: ${(err as Error).message}`);
      }
    });

    // Naming a plate reaches backwards, unlike a reading. The point of
    // naming 12D12345 is to learn that every past arrival was your own car,
    // and an undefined name withdraws the claim everywhere it was made.
    bus.on('plate.named', ({ text, name }) => {
      try {
        const touched = store.renamePlate(text, name);
        log.info(
          name
            ? `${text} is now "${name}" on ${touched} event(s)`
            : `${text} is no longer named, on ${touched} event(s)`,
        );
      } catch (err) {
        log.warn(`could not rename plate ${text}: ${(err as Error).message}`);
      }
    });

    bus.on('face.recognised', ({ eventId, name, similarity }) => {
      // The payload is shared with face.unknown, where there is no name by
      // definition. A recognised face always has one; this is the type
      // being honest rather than a case that happens.
      if (!name) return;
      try {
        // Added, not set: a person event can carry several people, and the
        // face hunt now follows up each of them. Setting would mean the last
        // one recognised erased the rest.
        store.addPerson(eventId, name, similarity);
      } catch (err) {
        log.warn(`could not record ${name} on ${eventId}: ${(err as Error).message}`);
      }
    });

    // Forgetting somebody has to reach the events as well as the gallery.
    // A name was removed because it was wrong — or because the person
    // asked — and in both cases the badges on the Events tab are the most
    // visible place it is still being asserted.
    // The gallery announcing who it holds. Anyone else named on an event
    // was forgotten at some point without the events hearing about it —
    // before this existed, or by editing the file by hand.
    bus.on('people.known', ({ names }) => {
      try {
        const cleared = store.keepOnlyPeople(names);
        if (cleared) {
          log.info(`cleared a name nobody knows any more from ${cleared} event(s)`);
        }
      } catch (err) {
        log.warn(`could not reconcile event names: ${(err as Error).message}`);
      }
    });

    bus.on('person.forgotten', ({ name }) => {
      try {
        const cleared = store.clearPerson(name);
        log.info(
          cleared
            ? `${name} was forgotten, and the name came off ${cleared} event(s)`
            : `${name} was forgotten; no event carried the name`,
        );
      } catch (err) {
        log.warn(`could not clear ${name} from events: ${(err as Error).message}`);
      }
    });
  }

  async startAll(): Promise<void> {
    const { config, log } = this.opts;
    const enabled = config.cameras.filter((c) => c.enabled !== false);

    this.wireBus();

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

  /**
   * Delete footage that has outlived its retention.
   *
   * Two clocks, as configured: a short one for all footage, and a longer one
   * for footage that overlaps an event. That is the cheap way to keep the
   * moments that mattered for a month while keeping everything else for a
   * few days.
   */
  private async sweepRetention(): Promise<void> {
    const { store, log } = this.opts;
    const recorders = [...this.workers.values()]
      .map((worker) => worker.recording)
      .filter((rec): rec is NonNullable<typeof rec> => Boolean(rec));
    if (!recorders.length) return;

    // The windows are the same for every camera, so they are built once.
    // An event's footage is its span plus the capture padding either side,
    // which is what a clip of it would need.
    const record = this.opts.config.record;
    const since = Date.now() - record.retainEventDays * 86_400_000;
    const windows = store
      .queryEvents({ since, limit: 100_000 })
      .map((event) => ({
        from: event.startedAt - record.preCapture * 1000,
        to: (event.endedAt ?? event.startedAt) + record.postCapture * 1000,
      }));

    for (const recorder of recorders) {
      try {
        await recorder.enforceRetention(windows);
      } catch (err) {
        log.warn(`retention failed: ${(err as Error).message}`);
      }
    }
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
      record: resolved.record ?? config.record,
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

  /** Save a still for an event that did not bring one.
   *
   *  Best effort on purpose: a camera that is briefly unreachable should cost
   *  the event its picture, not its existence. */
  private async captureSnapshot(eventId: string, cameraId: string): Promise<void> {
    const { config, store, log } = this.opts;
    const worker = this.workers.get(cameraId);
    if (!worker) return;

    const file = path.join(config.dataDir, 'snapshots', cameraId, `${eventId}.jpg`);
    if (existsSync(file)) return;

    try {
      await this.saveSnapshot(
        eventId,
        cameraId,
        await worker.takeSnapshot(),
        'a live grab, taken on arrival',
      );
    } catch (err) {
      log.debug(`no snapshot for ${eventId}: ${(err as Error).message}`);
    }
  }

  /** Write a picture for an event and point the store at it.
   *
   *  `from` says where the picture came from, and is logged. Two releases in
   *  a row shipped with this path quietly broken — once saving the wrong
   *  moment, once saving it only for events a person could be placed in —
   *  and neither was visible from outside: the Events tab showed a picture
   *  either way, and telling them apart meant opening the image and reading
   *  the clock burnt into the corner. Which in practice meant somebody had
   *  to walk past the door and then be asked whether they were in the
   *  result. Saying it here costs a line and makes every event, from
   *  whoever happens to pass, check the path for us. */
  private async saveSnapshot(
    eventId: string,
    cameraId: string,
    jpeg: Buffer,
    from: string,
  ): Promise<void> {
    const { config, store, log } = this.opts;
    const file = path.join(config.dataDir, 'snapshots', cameraId, `${eventId}.jpg`);
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, jpeg);
      store.setSnapshotPath(eventId, file);
      log.info(`the picture for ${eventId} is ${from}`);
    } catch (err) {
      log.warn(`could not save the picture for ${eventId}: ${(err as Error).message}`);
    }
  }

  private wireWorker(worker: CameraWorker, camera: CameraConfig): void {
    const { bus, store, config, log } = this.opts;

    worker.on('state', (payload) => bus.emit('camera.state', payload));
    worker.on('motion', (payload) => bus.emit('camera.motion', payload));
    worker.on('detections', (payload) => bus.emit('detection.raw', payload));

    // No store call here: the bus handler wired in startAll persists every
    // event, so this one is written by the same path as a plugin's.
    worker.on('event', ({ event, kind }) => {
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

    // Footage too, on the same clock. Note the order: events are pruned
    // first, so footage whose event has just expired loses the long
    // retention in the same pass rather than an hour later.
    await this.sweepRetention();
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
