import http from 'node:http';
import { createReadStream } from 'node:fs';
import { readdir, rm, stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Logger, MagpieConfig, MagpieEventName } from '@magpie/sdk';
import { encodeJpeg } from '@magpie/pipeline';
import type { EventBus } from './bus.js';
import type { EventStore } from './store.js';
import type { CameraManager } from './manager.js';
import type { PluginManager } from './plugins.js';
import { addCamera, removeCamera, saveCameraName, saveZones } from './config.js';
import { VERSION } from './version.js';
import {
  assessCleanup,
  findStrandedDataDirs,
  inspectDataDir,
  isInsideDir,
  removeDataDir,
} from './cleanup.js';


/** Pull the version out of an add-on manifest. A three-line parse rather than
 *  a YAML dependency in the hot path: the file is the Supervisor's, its shape
 *  is fixed, and a malformed one should read as "cannot tell" rather than
 *  throw. */
export function parseManifestVersion(manifest: string): string | undefined {
  const match = /^version:\s*["']?([0-9]+(?:\.[0-9]+)*)["']?\s*$/m.exec(manifest);
  return match?.[1];
}

/** Compare two dotted versions. Positive when a is newer. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    if (Number.isNaN(x) || Number.isNaN(y)) return 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/** Events pushed to connected browsers. Deliberately a whitelist: raw
 *  per-frame detections would flood a socket for no benefit. */
const PUSHED_EVENTS: MagpieEventName[] = [
  'camera.state',
  'camera.motion',
  'event.new',
  'event.update',
  'event.end',
  // So the Events list can put the name on a row that is already drawn: the
  // face pass finishes seconds after the event appeared.
  'face.recognised',
  'log',
];

const MJPEG_BOUNDARY = 'magpieframe';

export interface ApiOptions {
  config: MagpieConfig;
  configFile: string;
  /** Where the database lives, which cleanup must never touch. */
  databaseDir?: string;
  /** Where footage was written before the data directory moved, if it did. */
  previousDataDir?: string;
  bus: EventBus;
  store: EventStore;
  cameras: CameraManager;
  plugins: PluginManager;
  log: Logger;
  /** Directory holding the built web UI, if it has been built. */
  webDir?: string;
}

/**
 * HTTP and WebSocket API.
 *
 * Hand-rolled on node:http rather than pulling in a framework: the route count
 * is small, and the streaming endpoints (MJPEG, ranged mp4) need direct
 * control of the response socket anyway.
 */
export class ApiServer {
  private server?: http.Server;
  private wss?: WebSocketServer;
  private clients = new Set<WebSocket>();
  /**
   * The built web UI, held in memory.
   *
   * The dashboard is a couple of hundred kilobytes of files that cannot change
   * while the process runs, and reading them from disk on demand made the UI
   * hostage to every other filesystem call Magpie makes. Node runs those on
   * libuv's four-thread pool, and anything walking a NAS keeps that pool
   * full: the API stayed instant, because it touches no files, while the
   * page's JavaScript queued behind the share and never arrived at all. Read
   * once at startup, the UI cannot be starved by anything.
   */
  private web = new Map<string, Buffer>();

  constructor(private readonly opts: ApiOptions) {}

  async start(): Promise<void> {
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch((err) => {
        this.opts.log.warn(`request failed: ${(err as Error).message}`);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
        else res.end();
      });
    });

    this.wss = new WebSocketServer({ server, path: '/ws' });
    // A WebSocketServer with no 'error' listener crashes the process on any
    // error, including ones forwarded from the HTTP server it is attached to.
    this.wss.on('error', (err) => {
      this.opts.log.warn(`websocket server error: ${err.message}`);
    });
    this.wss.on('connection', (socket) => {
      this.clients.add(socket);
      socket.on('close', () => this.clients.delete(socket));
      socket.on('error', () => this.clients.delete(socket));
      // Send a snapshot of current state so a page that just loaded is not
      // blank until something happens to move.
      send(socket, 'hello', {
        cameras: this.opts.cameras.describeCameras(),
        recent: this.opts.store.queryEvents({ limit: 50 }),
      });
    });

    for (const name of PUSHED_EVENTS) {
      this.opts.bus.on(name, (payload) => this.broadcast(name, payload));
    }

    if (this.opts.webDir) await this.loadWeb(this.opts.webDir);

    this.server = server;
    const port = this.opts.config.port;

    await new Promise<void>((resolve, reject) => {
      const fail = (err: NodeJS.ErrnoException): void => {
        // A port clash is overwhelmingly the most common startup failure —
        // usually a previous Magpie that did not exit — so say so plainly
        // instead of handing the user a stack trace.
        if (err.code === 'EADDRINUSE') {
          reject(
            new Error(
              `port ${port} is already in use. Another Magpie may still be running, ` +
                'or change "port" in config.yaml.',
            ),
          );
          return;
        }
        if (err.code === 'EACCES') {
          reject(new Error(`not allowed to bind port ${port}. Try a port above 1024.`));
          return;
        }
        reject(err);
      };

      server.once('error', fail);
      // ws re-emits the HTTP server's 'error' on the WebSocketServer as well.
      // Without a listener here, a failed listen takes the process down with
      // an unhandled 'error' event even though the error was handled above.
      this.wss?.once('error', () => undefined);

      server.listen(port, () => {
        server.off('error', fail);
        resolve();
      });
    });
    this.opts.log.info(`API listening on http://localhost:${port}`);
  }

  private broadcast(event: string, payload: unknown): void {
    if (!this.clients.size) return;
    const message = JSON.stringify({ event, payload });
    for (const client of this.clients) {
      // readyState 1 is OPEN; writing to a closing socket throws.
      if (client.readyState === 1) {
        try {
          client.send(message);
        } catch {
          this.clients.delete(client);
        }
      }
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const route = url.pathname;

    // The UI is served from the same origin in production, but a dev Vite
    // server runs on another port, so CORS is needed for local development.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'content-type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    if (route === '/api/status') return this.getStatus(res);
    // Before the listing: a bare /api/cameras route that ignored the method
    // answered POSTs with the camera list, which looked like a silent success.
    if (route === '/api/cameras' && req.method === 'POST') return this.postCamera(req, res);
    if (route === '/api/cameras') return sendJson(res, 200, this.opts.cameras.describeCameras());
    if (route === '/api/config') return this.getConfig(res);
    if (route === '/api/update/check') return this.checkForUpdate(res);
    if (route === '/api/storage/previous') return this.getPreviousStorage(res);
    if (route === '/api/storage/cleanup' && req.method === 'POST') {
      return this.cleanupStorage(req, res);
    }
    if (route === '/api/events') return this.getEvents(url, res);

    let match: RegExpExecArray | null;

    if ((match = /^\/api\/cameras\/([^/]+)\/snapshot\.jpg$/.exec(route))) {
      return this.getSnapshot(match[1]!, res);
    }
    if ((match = /^\/api\/cameras\/([^/]+)\/stream\.mjpeg$/.exec(route))) {
      return this.streamMjpeg(match[1]!, req, res);
    }
    if ((match = /^\/api\/cameras\/([^/]+)$/.exec(route)) && req.method === 'DELETE') {
      return this.deleteCamera(match[1]!, res);
    }
    if ((match = /^\/api\/cameras\/([^/]+)\/name$/.exec(route)) && req.method === 'POST') {
      return this.saveCameraName(match[1]!, req, res);
    }
    if ((match = /^\/api\/cameras\/([^/]+)\/zones$/.exec(route)) && req.method === 'POST') {
      return this.saveZones(match[1]!, req, res);
    }
    if ((match = /^\/api\/events\/([^/]+)\/snapshot\.jpg$/.exec(route))) {
      return this.getEventSnapshot(match[1]!, req, res);
    }
    if ((match = /^\/api\/events\/([^/]+)$/.exec(route)) && req.method === 'DELETE') {
      return this.deleteEvent(match[1]!, res);
    }
    if ((match = /^\/api\/events\/([^/]+)$/.exec(route))) {
      const event = this.opts.store.getEvent(match[1]!);
      return event ? sendJson(res, 200, event) : sendJson(res, 404, { error: 'no such event' });
    }
    if (route.startsWith('/api/plugins/')) {
      return this.handlePluginRoute(route, url, req, res);
    }

    if (this.opts.webDir) return this.serveStatic(route, res);
    sendJson(res, 404, { error: 'not found' });
  }

  private getStatus(res: http.ServerResponse): void {
    const { cameras, store, plugins } = this.opts;
    sendJson(res, 200, {
      ok: true,
      version: VERSION,
      uptimeSeconds: Math.round(process.uptime()),
      // The path, so the UI can tell you where to add a camera instead of
      // guessing. Under Home Assistant it is nowhere near the repository
      // layout the dashboard used to name.
      configFile: this.opts.configFile,
      // describeCameras, not getStatuses: the same statuses plus each camera's
      // zones. The WebSocket's hello has always sent the fuller shape, and a
      // client that merged the two got a camera whose zones were undefined
      // whenever the poll landed first — which blanked the dashboard.
      cameras: cameras.describeCameras(),
      plugins: plugins.pluginIds(),
      devices: plugins.allDevices(),
      store: store.stats(),
    });
  }

  private getConfig(res: http.ServerResponse): void {
    // Credentials live in camera options; never hand them to a browser.
    const config = structuredClone(this.opts.config);
    for (const camera of config.cameras) {
      if (camera.options) camera.options = redactOptions(camera.options);
    }
    config.plugins = Object.fromEntries(
      Object.entries(config.plugins).map(([k, v]) => [k, redactOptions(v)]),
    ) as MagpieConfig['plugins'];
    sendJson(res, 200, config);
  }

  private getEvents(url: URL, res: http.ServerResponse): void {
    const q = url.searchParams;
    const num = (key: string): number | undefined => {
      const raw = q.get(key);
      if (raw === null) return undefined;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : undefined;
    };
    const events = this.opts.store.queryEvents({
      cameraId: q.get('camera') ?? undefined,
      label: q.get('label') ?? undefined,
      zone: q.get('zone') ?? undefined,
      since: num('since'),
      until: num('until'),
      limit: num('limit') ?? 100,
      offset: num('offset') ?? 0,
    });
    sendJson(res, 200, events);
  }


  private async getSnapshot(cameraId: string, res: http.ServerResponse): Promise<void> {
    const worker = this.opts.cameras.getWorker(cameraId);
    if (!worker) {
      sendJson(res, 404, { error: 'no such camera' });
      return;
    }
    try {
      const jpeg = await worker.takeSnapshot();
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'content-length': jpeg.length,
        // A snapshot is a live value; caching it would freeze the dashboard.
        'cache-control': 'no-store',
      });
      res.end(jpeg);
    } catch (err) {
      sendJson(res, 503, { error: (err as Error).message });
    }
  }

  /**
   * MJPEG live view.
   *
   * Chosen because it works in every browser with no client-side player, no
   * transcode pipeline and no negotiation: each frame we already decoded for
   * detection is encoded to JPEG and pushed. It costs more bandwidth than
   * fragmented MP4 and carries no audio, so low-latency HLS or WebRTC is the
   * natural upgrade — but this is reliable today, which matters more for a
   * dashboard grid.
   */
  private async streamMjpeg(
    cameraId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const worker = this.opts.cameras.getWorker(cameraId);
    if (!worker) {
      sendJson(res, 404, { error: 'no such camera' });
      return;
    }

    const fps = Math.min(Math.max(Number(new URL(req.url ?? '', 'http://x').searchParams.get('fps') ?? 4), 1), 15);
    res.writeHead(200, {
      'content-type': `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`,
      // The same boundary again, in a header of its own.
      //
      // Home Assistant's ingress proxy rewrites the content-type to bare
      // "multipart/x-mixed-replace" and drops the boundary parameter, which
      // leaves a client unable to parse a stream whose body is perfectly
      // intact. A custom header passes through untouched, so the dashboard can
      // find the boundary either way.
      'x-magpie-boundary': MJPEG_BOUNDARY,
      'cache-control': 'no-store',
      connection: 'close',
    });

    let closed = false;
    let lastFrameAt = -1;
    req.on('close', () => {
      closed = true;
    });

    const interval = 1000 / fps;
    while (!closed && !res.destroyed) {
      const frame = worker.getLatestFrame();
      // Skip if the pipeline has not produced anything new: re-encoding the
      // same frame would waste CPU on every connected viewer.
      if (frame && frame.at !== lastFrameAt) {
        lastFrameAt = frame.at;
        try {
          const jpeg = await encodeJpeg({
            ffmpegPath: this.opts.config.ffmpegPath,
            rgb: frame.rgb,
            width: frame.width,
            height: frame.height,
            quality: 6,
          });
          if (closed || res.destroyed) break;
          res.write(
            `--${MJPEG_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
          );
          // Respect backpressure: without this a slow client would make the
          // server buffer frames without limit.
          const flushed = res.write(jpeg);
          res.write('\r\n');
          if (!flushed) await once(res, 'drain');
        } catch (err) {
          this.opts.log.debug(`mjpeg encode failed: ${(err as Error).message}`);
        }
      }
      await delay(interval);
    }
    res.end();
  }

  private async getEventSnapshot(
    eventId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const event = this.opts.store.getEvent(eventId);
    const file = event?.snapshotPath;
    if (!event || !file) {
      sendJson(res, 404, { error: 'no snapshot for this event' });
      return;
    }
    await serveFile(file, 'image/jpeg', req, res, this.opts.log);
  }

  /** Persist zones drawn in the UI back to config.yaml.
   *
   *  Writing them to the YAML rather than a database keeps the config the
   *  single source of truth: what you see in the file is what the system runs. */
  /**
   * Rename a camera, everywhere the name is read.
   *
   * The id is untouched on purpose: it is the snapshot folder, the MQTT topic
   * and the foreign key on every stored event, so renaming it would orphan
   * the lot. Only the label changes, which is the thing anybody actually
   * wanted changed.
   */
  private async saveCameraName(
    cameraId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const camera = this.opts.config.cameras.find((c) => c.id === cameraId);
    if (!camera) {
      sendJson(res, 404, { error: 'no such camera' });
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      sendJson(res, 400, { error: 'body must be JSON' });
      return;
    }
    const name = (body as { name?: unknown })?.name;
    if (typeof name !== 'string' || !name.trim()) {
      sendJson(res, 400, { error: 'expected { name: "..." }' });
      return;
    }

    let saved;
    try {
      saved = await saveCameraName(this.opts.configFile, cameraId, name);
    } catch (err) {
      // Written first, then applied. The opposite order is how you get a
      // dashboard showing a name that the next restart throws away.
      sendJson(res, 400, { error: (err as Error).message });
      return;
    }

    const was = camera.name;
    camera.name = name.trim();
    this.opts.log.info(`camera ${cameraId} renamed from "${was}" to "${camera.name}"`);

    // So Home Assistant renames too. The MQTT bridge names its device after
    // the camera, and Home Assistant only learns a new name when discovery is
    // published again — without this the dashboard would say one thing and
    // every notification another.
    this.opts.bus.emit('camera.renamed', { cameraId, name: camera.name });

    sendJson(res, 200, { status: 200, name: camera.name, file: saved.file, shadowed: saved.shadowed });
  }

  private async saveZones(
    cameraId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const camera = this.opts.config.cameras.find((c) => c.id === cameraId);
    if (!camera) {
      sendJson(res, 404, { error: 'no such camera' });
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      sendJson(res, 400, { error: 'body must be JSON' });
      return;
    }
    const zones = (body as { zones?: unknown })?.zones;
    if (!Array.isArray(zones)) {
      sendJson(res, 400, { error: 'expected { zones: [...] }' });
      return;
    }

    // Renames are sent explicitly rather than worked out by comparing the
    // old zones with the new ones. A diff cannot tell a rename from a
    // delete-and-add without guessing, and guessing wrong here either
    // rewrites history that should have been left alone or leaves events
    // pointing at a zone that no longer exists. The editor knows which it
    // did, so it says so.
    const renames = (body as { renames?: unknown })?.renames;
    const moves: { from: string; to: string }[] = [];
    if (renames !== undefined) {
      if (!Array.isArray(renames)) {
        sendJson(res, 400, { error: 'renames must be a list of { from, to }' });
        return;
      }
      for (const entry of renames) {
        const from = (entry as { from?: unknown })?.from;
        const to = (entry as { to?: unknown })?.to;
        if (typeof from !== 'string' || typeof to !== 'string' || !from.trim() || !to.trim()) {
          sendJson(res, 400, { error: 'each rename needs a from and a to' });
          return;
        }
        if (from !== to) moves.push({ from, to });
      }
    }

    camera.zones = zones as typeof camera.zones;

    let saved;
    try {
      saved = await saveZones(this.opts.configFile, cameraId, zones);
    } catch (err) {
      // The zones are already live in memory, but the user should not be told
      // they were saved when they were not: they would be lost on restart.
      this.opts.log.error(`zones for ${cameraId} could not be written: ${(err as Error).message}`);
      sendJson(res, 500, { error: `zones applied but not saved: ${(err as Error).message}` });
      return;
    }

    const worker = this.opts.cameras.getWorker(cameraId);
    worker?.updateConfig(camera, this.opts.config.motion);
    this.opts.log.info(`zones updated for ${cameraId} (${zones.length})`);

    // History after the file, on the same reasoning as renaming a camera:
    // rewriting events for a rename that then failed to save would leave
    // the events renamed and the config not.
    let moved = 0;
    for (const move of moves) {
      try {
        const touched = this.opts.store.renameZone(cameraId, move.from, move.to);
        moved += touched;
        this.opts.log.info(
          `zone "${move.from}" is now "${move.to}" on ${cameraId}, across ${touched} event(s)`,
        );
      } catch (err) {
        this.opts.log.warn(
          `zones saved, but past events still say "${move.from}": ${(err as Error).message}`,
        );
      }
    }
    if (saved.shadowed) {
      this.opts.log.warn(
        `config.local.yaml also sets zones for ${cameraId}, so it will override what was just ` +
          'saved on the next restart; remove the zones from the local file',
      );
    }
    sendJson(res, 200, { ok: true, zones: camera.zones, shadowed: saved.shadowed, renamedEvents: moved });
  }

  /**
   * Add a camera to the configuration.
   *
   * Writes only; it does not start the camera. Magpie builds its pipelines at
   * startup, so a camera added here begins recording on the next restart —
   * which the response says plainly rather than leaving the dashboard looking
   * like nothing happened.
   */
  /**
   * Ask whether a newer version has been published.
   *
   * Only ever when asked. Magpie's whole claim is that it keeps to itself, and
   * a background update check would quietly make that untrue — a request to a
   * third party on a schedule, from a machine watching your house, is exactly
   * the kind of thing people install this to avoid. So there is no timer: this
   * runs when someone presses the button, and nothing but the request itself
   * is sent.
   */
  /** Take a camera out of the configuration. Its footage stays where it is. */
  /**
   * Remove one event and the still kept for it alone.
   *
   * For the entries that should never have been there: the detector that was
   * briefly enabled and invented people, a test run, a camera pointed at a
   * television. Retention eventually takes them, but "eventually" is a month
   * of a list with somebody's imagination in it.
   *
   * The still goes too. It exists because this event existed, and keeping a
   * picture of nothing after deleting its reason is just a file nobody will
   * ever find. The NVR's own recording is untouched.
   */
  private async deleteEvent(eventId: string, res: http.ServerResponse): Promise<void> {
    const event = this.opts.store.deleteEvent(eventId);
    if (!event) {
      sendJson(res, 404, { error: 'no such event' });
      return;
    }

    const removed: string[] = [];
    for (const file of [event.snapshotPath]) {
      if (!file) continue;
      // The paths came out of our own database, so this should always pass.
      // It is here for the day it does not.
      if (!isInsideDir(file, this.opts.config.dataDir)) {
        this.opts.log.warn(`refusing to delete ${file}: it is outside ${this.opts.config.dataDir}`);
        continue;
      }
      try {
        await rm(file, { force: true });
        removed.push(path.basename(file));
      } catch (err) {
        this.opts.log.warn(`could not delete ${file}: ${(err as Error).message}`);
      }
    }

    this.opts.log.info(
      `event ${eventId} deleted (${event.label} on ${event.cameraId})` +
        (removed.length ? `, with ${removed.join(' and ')}` : ''),
    );
    sendJson(res, 200, { ok: true, id: eventId, removedFiles: removed });
  }

  private async deleteCamera(cameraId: string, res: http.ServerResponse): Promise<void> {
    try {
      const result = await removeCamera(this.opts.configFile, cameraId);
      this.opts.log.info(
        `camera ${cameraId} removed from ${result.removedFrom.map((f) => path.basename(f)).join(' and ')}`,
      );
      sendJson(res, 200, { ok: true, id: cameraId, restartRequired: true });
    } catch (err) {
      sendJson(res, 404, { error: (err as Error).message });
    }
  }

  /** Footage stranded by a move, if there is any. */
  private async getPreviousStorage(res: http.ServerResponse): Promise<void> {
    const candidates = await this.strandedDirectories();
    const first = candidates[0];
    sendJson(res, 200, {
      present: candidates.length > 0,
      candidates,
      // The first candidate flattened into the response, because the dashboard
      // deals with one at a time and this keeps it from having to choose.
      ...(first ?? { path: '', exists: false, entries: [], unexpected: [], bytes: 0 }),
    });
  }

  /**
   * Directories that look like Magpie's and are not in use.
   *
   * Computed on every request rather than cached: this list is what cleanup is
   * allowed to touch, so it must describe the disk as it is now, not as it was
   * when the server started.
   */
  private async strandedDirectories(): Promise<
    Array<Awaited<ReturnType<typeof inspectDataDir>>>
  > {
    const inUse = [this.opts.config.dataDir, this.opts.databaseDir ?? this.opts.config.dataDir];
    const results: Array<Awaited<ReturnType<typeof inspectDataDir>>> = [];

    // What the server recorded, if it recorded anything.
    const previous = this.opts.previousDataDir;
    if (previous && assessCleanup({ target: previous, inUse }).ok) {
      const report = await inspectDataDir(previous);
      if (report.exists && report.entries.length) results.push(report);
    }

    // And whatever is lying around in the places footage is kept. An install
    // that moved before any of this existed has nothing recorded at all.
    const roots = [path.dirname(this.opts.config.dataDir), '/media', '/share'];
    for (const found of await findStrandedDataDirs({ roots, inUse })) {
      if (!results.some((r) => r.path === found.path)) results.push(found);
    }

    return results;
  }

  /**
   * Remove a previous data directory.
   *
   * Only the one the server itself recorded, never a path the caller chose.
   * That is the whole security model here: a service that mounts /media and
   * /share read-write must not take deletion targets from anyone, and a
   * dashboard behind ingress has no user accounts of its own to trust.
   */
  private async cleanupStorage(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: { confirm?: boolean; path?: string };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'body must be JSON' });
      return;
    }
    if (!body.confirm) {
      sendJson(res, 400, { error: 'confirm must be true' });
      return;
    }
    // The target must be one the server itself just offered. The request says
    // which, so the caller can be sure of what it is deleting, but it cannot
    // name anything the server did not already find and approve.
    const candidates = await this.strandedDirectories();
    if (!candidates.length) {
      sendJson(res, 404, { error: 'there is no stranded data directory to remove' });
      return;
    }
    const chosen = body.path
      ? candidates.find((c) => c.path === body.path)
      : candidates[0];
    if (!chosen) {
      sendJson(res, 409, {
        error: `${body.path} is not one of the directories this server found: ` +
          candidates.map((c) => c.path).join(', '),
      });
      return;
    }

    const verdict = assessCleanup({
      target: chosen.path,
      inUse: [this.opts.config.dataDir, this.opts.databaseDir ?? this.opts.config.dataDir],
    });
    if (!verdict.ok) {
      sendJson(res, 400, { error: verdict.reason });
      return;
    }

    try {
      const result = await removeDataDir(verdict.target);
      this.opts.log.info(
        `removed previous data directory ${verdict.target} (${result.removed.join(', ')}, ` +
          `${(result.bytes / 1024 ** 3).toFixed(1)} GB)`,
      );
      sendJson(res, 200, { ok: true, path: verdict.target, ...result });
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
  }

  private async checkForUpdate(res: http.ServerResponse): Promise<void> {
    const settings = this.opts.config.updates;
    if (!settings?.enabled) {
      sendJson(res, 200, { enabled: false, current: VERSION });
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetch(settings.manifestUrl, {
        signal: controller.signal,
        headers: { accept: 'text/plain' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      const latest = parseManifestVersion(text);
      if (!latest) throw new Error('no version in the published manifest');

      sendJson(res, 200, {
        enabled: true,
        current: VERSION,
        latest,
        updateAvailable: compareVersions(latest, VERSION) > 0,
        checkedAt: Date.now(),
        source: settings.manifestUrl,
      });
    } catch (err) {
      const message = (err as Error).name === 'AbortError' ? 'timed out' : (err as Error).message;
      this.opts.log.debug(`update check failed: ${message}`);
      sendJson(res, 200, { enabled: true, current: VERSION, error: message });
    } finally {
      clearTimeout(timer);
    }
  }

  private async postCamera(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: { id?: string; name?: string; options?: Record<string, unknown>; secrets?: Record<string, unknown> };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'body must be JSON' });
      return;
    }

    if (!body.id || !body.options || typeof body.options !== 'object') {
      sendJson(res, 400, { error: 'id and options are required' });
      return;
    }

    try {
      const result = await addCamera(
        this.opts.configFile,
        { id: body.id, name: body.name, options: body.options },
        body.secrets,
      );
      this.opts.log.info(
        `camera ${body.id} written to ${path.basename(result.file)}` +
          (result.localFile ? ` with credentials in ${path.basename(result.localFile)}` : ''),
      );
      sendJson(res, 201, {
        ok: true,
        id: body.id,
        file: result.file,
        localFile: result.localFile,
        // There is no hot reload, and pretending otherwise would be worse than
        // saying so.
        restartRequired: true,
      });
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
  }

  private async handlePluginRoute(
    route: string,
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const rest = route.slice('/api/plugins/'.length);
    const slash = rest.indexOf('/');
    const pluginId = slash === -1 ? rest : rest.slice(0, slash);
    const subPath = slash === -1 ? '/' : rest.slice(slash);

    const match = this.opts.plugins
      .getRoutes()
      .find((r) => r.pluginId === pluginId && r.path === subPath && r.method === req.method);
    if (!match) {
      sendJson(res, 404, { error: 'no such plugin route' });
      return;
    }

    let body: unknown;
    if (req.method === 'POST') {
      const raw = await readBody(req);
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
    }

    const result = await match.handler({
      path: subPath,
      query: Object.fromEntries(url.searchParams),
      body,
    });
    const status = result.status ?? 200;
    if (Buffer.isBuffer(result.body)) {
      // Binary, written as it is. A Buffer is an object, so without this it
      // fell through to JSON and arrived as a few thousand numbered bytes —
      // which is how a plugin serving an image discovers it cannot.
      res.writeHead(status, {
        'content-type': result.contentType ?? 'application/octet-stream',
        'content-length': result.body.length,
        'cache-control': 'no-store',
      });
      res.end(result.body);
    } else if (result.contentType && typeof result.body !== 'object') {
      res.writeHead(status, { 'content-type': result.contentType });
      res.end(String(result.body));
    } else {
      sendJson(res, status, result.body);
    }
  }

  /**
   * Read the built web UI into memory, once.
   *
   * A failure here is not fatal: the UI is missing either way, and a Magpie
   * recording footage without a dashboard is worth more than one that refuses
   * to start.
   */
  private async loadWeb(webDir: string): Promise<void> {
    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        // Keyed by URL path, so serving is a map lookup and no request can
        // turn into a filesystem path at all.
        const key = path.relative(webDir, full).split(path.sep).join('/');
        this.web.set(key, await readFile(full));
      }
    };

    try {
      await walk(webDir);
      const bytes = [...this.web.values()].reduce((sum, b) => sum + b.length, 0);
      this.opts.log.debug(
        `web UI loaded: ${this.web.size} file(s), ${Math.round(bytes / 1024)}KB`,
      );
    } catch (err) {
      this.opts.log.warn(
        `web UI not loaded from ${webDir}: ${(err as Error).message}. ` +
          'Run "npm run web:build" if you want the dashboard.',
      );
    }
  }

  /** Serve the built web UI, falling back to index.html so client-side
   *  routing works on a deep link. */
  private serveStatic(route: string, res: http.ServerResponse): void {
    const rel = route === '/' ? 'index.html' : route.replace(/^\/+/, '');
    const body = this.web.get(rel);
    if (body) {
      res.writeHead(200, { 'content-type': contentTypeFor(rel) });
      res.end(body);
      return;
    }

    // A deep link is a route the client router owns, so hand it the shell.
    // A missing asset, though, is a broken build: answering with HTML makes a
    // script tag fail on a MIME type instead of saying what is wrong.
    if (rel.startsWith('assets/')) {
      sendJson(res, 404, { error: `no such asset: ${rel}` });
      return;
    }
    const index = this.web.get('index.html');
    if (!index) {
      sendJson(res, 404, { error: 'web UI is not built. Run: npm run web:build' });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(index);
  }

  async stop(): Promise<void> {
    for (const client of this.clients) {
      try {
        client.close();
      } catch {
        // Already gone.
      }
    }
    this.clients.clear();
    this.wss?.close();
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      // An open MJPEG stream would otherwise hold the server open forever.
      this.server.closeAllConnections?.();
    });
  }
}

/**
 * Serve a file with Range support.
 *
 * Browsers issue a ranged request for mp4 playback and seeking; without this
 * the video element either refuses to play or cannot scrub.
 */
async function serveFile(
  file: string,
  contentType: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  log: Logger,
): Promise<void> {
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    sendJson(res, 404, { error: 'file missing from disk' });
    return;
  }

  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': size,
      'accept-ranges': 'bytes',
    });
    createReadStream(file).pipe(res);
    return;
  }

  const m = /bytes=(\d*)-(\d*)/.exec(range);
  const start = m?.[1] ? Number(m[1]) : 0;
  const end = m?.[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (!Number.isFinite(start) || start > end || start >= size) {
    res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
    return;
  }

  res.writeHead(206, {
    'content-type': contentType,
    'content-length': end - start + 1,
    'content-range': `bytes ${start}-${end}/${size}`,
    'accept-ranges': 'bytes',
  });
  const stream = createReadStream(file, { start, end });
  stream.on('error', (err) => {
    log.debug(`range read failed: ${err.message}`);
    res.end();
  });
  stream.pipe(res);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(json),
  });
  res.end(json);
}

function send(socket: WebSocket, event: string, payload: unknown): void {
  try {
    socket.send(JSON.stringify({ event, payload }));
  } catch {
    // Socket closed between accept and first write.
  }
}

function readBody(req: http.IncomingMessage, limit = 1_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Keys whose values must never reach a browser.
 *
 * `pin` and `pincode` are here because a HomeKit pairing code is a credential,
 * not a setting: anyone who can read it can pair with the bridge and watch
 * every camera on it. That is not obvious from the name, which is exactly why
 * it is worth stating.
 */
const SECRET_KEY_PATTERN = /pass|secret|token|key|credential|pin|auth|salt|cookie/i;

/** Replace anything that looks like a secret before config reaches a client.
 *  Exported so the redaction rules can be regression-tested directly. */
export function redactOptions(options: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      out[key] = '***';
    } else if (typeof value === 'string') {
      // Credentials embedded in a URL, for any scheme — rtsp, mqtt, http.
      out[key] = value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1***:***@');
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      // Nested blocks are redacted too; a stream list or a sub-object would
      // otherwise sail straight past the key check above.
      out[key] = redactOptions(value as Record<string, unknown>);
    } else if (Array.isArray(value)) {
      out[key] = value.map((entry) =>
        entry && typeof entry === 'object'
          ? redactOptions(entry as Record<string, unknown>)
          : typeof entry === 'string'
            ? entry.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1***:***@')
            : entry,
      );
    } else {
      out[key] = value;
    }
  }
  return out;
}

function contentTypeFor(file: string): string {
  const ext = path.extname(file).toLowerCase();
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.map': 'application/json; charset=utf-8',
  };
  return types[ext] ?? 'application/octet-stream';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function once(emitter: http.ServerResponse, event: string): Promise<void> {
  return new Promise((resolve) => emitter.once(event, () => resolve()));
}
