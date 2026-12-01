import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { MagpiePlugin, PluginHost } from '@magpie/sdk';
import { FaceRecogniser, type RgbImage } from './recogniser.js';
import {
  DEFAULT_THRESHOLD,
  bestMatch,
  isUsefulExample,
  similarity,
  type Person,
} from './people.js';

/**
 * Putting names to faces, on your own machine.
 *
 * Off unless switched on, and that is not a formality. Object detection
 * records that a person was in the driveway; this builds a list of who, which
 * is a different kind of thing to keep — it includes visitors, neighbours and
 * passers-by who never agreed to be in it, and in some places it carries legal
 * weight as well as the obvious moral one. So it is opt-in, everything stays
 * on this machine, and every face it holds can be deleted from the dashboard.
 *
 * It runs on event snapshots rather than on every frame: a face appears once
 * per event, and running two models five times a second on a Raspberry Pi to
 * learn the same thing repeatedly would cost more than the rest of the system
 * put together.
 */

interface FaceSettings {
  enabled?: boolean;
  /** How alike two faces must be to count as the same person. */
  threshold?: number;
  /** Lowest detection confidence to consider a face at all. */
  minScore?: number;
}

interface UnknownFace {
  id: string;
  eventId: string;
  cameraId: string;
  at: number;
  embedding: number[];
  /** Where the crop was written, for the dashboard to show. */
  image: string;
}

interface Store {
  people: Person[];
  unknown: UnknownFace[];
}

const MAX_UNKNOWN = 40;

/** Snapshots are decoded to this width, whatever they were saved at. Faces
 *  smaller than a few dozen pixels across are not recognisable anyway, and a
 *  5120-wide frame would cost a great deal to decode for nothing. */
const DECODE_WIDTH = 640;

class FaceRecognitionPlugin implements MagpiePlugin {
  readonly id = 'recognise-faces';
  readonly name = 'Face Recognition';

  private recogniser?: FaceRecogniser;
  private ort?: Parameters<FaceRecogniser['load']>[0];
  private store: Store = { people: [], unknown: [] };
  private storePath = '';
  private storageDir = '';
  private settings: FaceSettings = {};
  private host?: PluginHost;
  private unsubscribe?: () => void;
  private scan?: { done: number; total: number; found: number };

  async onLoad(host: PluginHost): Promise<void> {
    this.host = host;
    this.settings = host.settings as FaceSettings;
    this.storageDir = host.storageDir;
    this.storePath = path.join(host.storageDir, 'people.json');

    this.registerRoutes(host);

    if (this.settings.enabled !== true) {
      host.log.info(
        'face recognition is off. It builds a list of who your cameras see, including ' +
          'visitors who did not ask to be in it, so it is opt-in: turn on ' +
          'face_recognition in the add-on configuration, or set ' +
          'plugins["recognise-faces"].enabled in config.yaml.',
      );
      return;
    }

    await this.loadStore();

    try {
      this.ort = (await import('onnxruntime-node')) as unknown as Parameters<
        FaceRecogniser['load']
      >[0];
    } catch {
      host.log.error('onnxruntime-node is not installed; face recognition cannot run');
      return;
    }

    const modelsDir = path.join(host.rootDir, 'models');
    this.recogniser = new FaceRecogniser({ modelsDir, minScore: this.settings.minScore ?? 0.6 });
    try {
      await this.recogniser.load(this.ort);
    } catch (err) {
      host.log.error(
        `face models could not be loaded (${(err as Error).message}). ` +
          'Run "npm run model:fetch -- --yunet" and "--sface".',
      );
      this.recogniser = undefined;
      return;
    }

    host.log.info(
      `face recognition ready: ${this.store.people.length} person(s) known, ` +
        `${this.store.unknown.length} face(s) waiting to be named`,
    );

    // Snapshots, not frames: one look per event is enough to learn who it was.
    this.unsubscribe = host.on('event.new', (event) => {
      void this.examine(event as { id: string; cameraId: string; label: string });
    });
  }

  async onUnload(): Promise<void> {
    this.unsubscribe?.();
    await this.save();
  }

  /** Look at one event's snapshot, if it was a person. */
  private async examine(event: { id: string; cameraId: string; label: string }): Promise<void> {
    if (!this.recogniser?.ready || !this.ort || !this.host) return;
    // Only people have faces worth looking for, and only a person event will
    // ever have one in frame.
    if (event.label !== 'person') return;

    const snapshot = path.join(
      this.host.config.dataDir,
      'snapshots',
      event.cameraId,
      `${event.id}.jpg`,
    );

    // The core writes the snapshot as the event opens, so give it a moment
    // rather than racing it for the file.
    await delay(1500);

    let image: RgbImage;
    try {
      image = await decodeJpeg(this.host.config.ffmpegPath, snapshot);
    } catch {
      return;
    }

    let faces;
    try {
      faces = await this.recogniser.recognise(image, this.ort);
    } catch (err) {
      this.host.log.debug(`face recognition failed on ${event.id}: ${(err as Error).message}`);
      return;
    }
    if (!faces.length) return;

    const threshold = this.settings.threshold ?? DEFAULT_THRESHOLD;
    for (const face of faces) {
      const match = bestMatch(face.embedding, this.store.people, threshold);

      if (match) {
        this.host.log.info(
          `${match.person.name} on ${event.cameraId} (${(match.similarity * 100).toFixed(0)}%)`,
        );
        // A confident sighting in different conditions is worth remembering.
        if (isUsefulExample(face.embedding, match.person)) {
          match.person.embeddings.push(face.embedding);
          await this.save();
        }
        continue;
      }

      await this.remember(event, face.embedding, image, face);
    }
  }

  /**
   * Look through snapshots already on disk.
   *
   * Waiting for the next person to walk past is a poor way to populate a list
   * of who has been here, when every event already kept a picture. This walks
   * those pictures newest first and treats each like a live sighting: a known
   * face is counted, an unknown one joins the queue to be named.
   *
   * Newest first because the recent ones are the people still around, and a
   * scan of a month of footage is one somebody will stop halfway through.
   */
  private async scanStoredSnapshots(limit: number): Promise<void> {
    if (!this.recogniser?.ready || !this.ort || !this.host) return;

    const root = path.join(this.host.config.dataDir, 'snapshots');
    const files: Array<{ path: string; at: number }> = [];

    let cameras: string[];
    try {
      cameras = await readdir(root);
    } catch {
      this.host.log.warn(`no snapshots to scan at ${root}`);
      return;
    }

    for (const camera of cameras) {
      let names: string[];
      try {
        names = await readdir(path.join(root, camera));
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.jpg')) continue;
        const full = path.join(root, camera, name);
        try {
          files.push({ path: full, at: (await stat(full)).mtimeMs });
        } catch {
          // Deleted by retention while we looked at it.
        }
      }
    }

    files.sort((a, b) => b.at - a.at);
    const chosen = files.slice(0, limit);
    this.scan = { done: 0, total: chosen.length, found: 0 };
    this.host.log.info(`scanning ${chosen.length} stored snapshot(s) for faces`);

    for (const file of chosen) {
      if (!this.scan) break; // Cancelled by an unload.
      try {
        const image = await decodeJpeg(this.host.config.ffmpegPath, file.path);
        const faces = await this.recogniser.recognise(image, this.ort);
        const threshold = this.settings.threshold ?? DEFAULT_THRESHOLD;

        for (const face of faces) {
          const match = bestMatch(face.embedding, this.store.people, threshold);
          if (match) continue; // Already known; a stored picture adds nothing.
          const eventId = path.basename(file.path, '.jpg');
          const cameraId = path.basename(path.dirname(file.path));
          await this.remember({ id: eventId, cameraId }, face.embedding, image, face);
          this.scan.found += 1;
        }
      } catch {
        // One unreadable snapshot is not a reason to abandon the rest.
      }
      this.scan.done += 1;
      // Yield between images: on a Pi this is the heaviest thing running, and
      // recording matters more than filling a list quickly.
      await delay(50);
    }

    this.host.log.info(
      `scan finished: ${this.scan.found} new face(s) from ${this.scan.done} snapshot(s)`,
    );
    this.scan = undefined;
  }

  /** Keep an unrecognised face so it can be named later. */
  private async remember(
    event: { id: string; cameraId: string },
    embedding: number[],
    image: RgbImage,
    face: { x: number; y: number; width: number; height: number },
  ): Promise<void> {
    if (!this.host) return;

    // One stranger, one entry.
    //
    // A person who lingers produces an event every few seconds, and each one
    // carries the same face. Without this the queue fills with forty copies
    // of whoever stood on the doorstep longest, and the people seen once —
    // the ones you actually want to look at — fall off the end.
    const duplicate = this.store.unknown.find(
      (face) => similarity(embedding, face.embedding) > 0.6,
    );
    if (duplicate) return;

    const id = randomUUID();
    const facesDir = path.join(this.storageDir, 'faces');
    await mkdir(facesDir, { recursive: true });
    const file = path.join(facesDir, `${id}.jpg`);

    try {
      await writeCrop(this.host.config.ffmpegPath, image, face, file);
    } catch {
      return;
    }

    this.store.unknown.unshift({
      id,
      eventId: event.id,
      cameraId: event.cameraId,
      at: Date.now(),
      embedding,
      image: file,
    });
    // A bounded queue, because a busy street would otherwise fill the disk
    // with the faces of strangers nobody will ever name.
    this.store.unknown = this.store.unknown.slice(0, MAX_UNKNOWN);
    await this.save();
  }

  private registerRoutes(host: PluginHost): void {
    host.route('GET', '/people', async () => ({
      body: {
        enabled: this.settings.enabled === true,
        ready: Boolean(this.recogniser?.ready),
        scanning: this.scan,
        people: this.store.people.map((person) => ({
          id: person.id,
          name: person.name,
          examples: person.embeddings.length,
          createdAt: person.createdAt,
        })),
        unknown: this.store.unknown.map((face) => ({
          id: face.id,
          cameraId: face.cameraId,
          eventId: face.eventId,
          at: face.at,
        })),
      },
    }));

    // The crop itself, so the dashboard can show who it is asking about.
    // Named faces keep no image: once a face has a name, the numbers are
    // what matching uses, and a stored photograph of someone is a heavier
    // thing to keep than the vector derived from it.
    host.route('GET', '/face', async (req) => {
      const id = req.query.id;
      const face = this.store.unknown.find((f) => f.id === id);
      if (!face) return { status: 404, body: { error: 'no such face' } };
      try {
        return { contentType: 'image/jpeg', body: await readFile(face.image) };
      } catch {
        return { status: 404, body: { error: 'the crop is no longer on disk' } };
      }
    });

    // Go back over snapshots already recorded.
    host.route('POST', '/scan', async (req) => {
      if (!this.recogniser?.ready) {
        return { status: 400, body: { error: 'face recognition is not running' } };
      }
      if (this.scan) {
        return { status: 409, body: { error: 'a scan is already running', progress: this.scan } };
      }
      const body = (req.body ?? {}) as { limit?: number };
      const limit = Math.min(Math.max(Number(body.limit) || 200, 1), 2000);
      // Deliberately not awaited: a scan of hundreds of images takes minutes
      // on a Pi, and an HTTP request that hangs for minutes is a worse answer
      // than one that says it has started.
      void this.scanStoredSnapshots(limit);
      return { body: { ok: true, started: true, limit } };
    });

    // Name one of the waiting faces, creating the person if they are new.
    host.route('POST', '/name', async (req) => {
      const body = (req.body ?? {}) as { faceId?: string; name?: string; personId?: string };
      if (!body.faceId || !(body.name || body.personId)) {
        return { status: 400, body: { error: 'faceId and either name or personId are required' } };
      }

      const index = this.store.unknown.findIndex((f) => f.id === body.faceId);
      if (index === -1) return { status: 404, body: { error: 'no such face' } };
      const [face] = this.store.unknown.splice(index, 1);

      let person = body.personId
        ? this.store.people.find((p) => p.id === body.personId)
        : this.store.people.find((p) => p.name.toLowerCase() === body.name?.toLowerCase());

      if (!person) {
        person = {
          id: randomUUID(),
          name: (body.name ?? 'Unnamed').trim(),
          embeddings: [],
          createdAt: Date.now(),
        };
        this.store.people.push(person);
      }
      person.embeddings.push(face!.embedding);
      await this.save();

      host.log.info(`face named: ${person.name} (${person.embeddings.length} example(s))`);
      return { body: { ok: true, person: { id: person.id, name: person.name } } };
    });

    // Forget a person entirely, or one waiting face.
    host.route('POST', '/forget', async (req) => {
      const body = (req.body ?? {}) as { personId?: string; faceId?: string };
      const before = this.store.people.length + this.store.unknown.length;

      if (body.personId) {
        this.store.people = this.store.people.filter((p) => p.id !== body.personId);
      }
      if (body.faceId) {
        this.store.unknown = this.store.unknown.filter((f) => f.id !== body.faceId);
      }

      const removed = before - (this.store.people.length + this.store.unknown.length);
      if (removed) await this.save();
      return { body: { ok: true, removed } };
    });
  }

  private async loadStore(): Promise<void> {
    try {
      this.store = JSON.parse(await readFile(this.storePath, 'utf8')) as Store;
      this.store.people ??= [];
      this.store.unknown ??= [];
    } catch {
      this.store = { people: [], unknown: [] };
    }
  }

  private async save(): Promise<void> {
    await mkdir(this.storageDir, { recursive: true });
    await writeFile(this.storePath, JSON.stringify(this.store, null, 2), 'utf8');
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Decode a JPEG to raw RGB using the ffmpeg that is already a dependency. */
function decodeJpeg(ffmpegPath: string, file: string): Promise<RgbImage> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', file,
      // Width fixed, height whatever the aspect ratio gives, rounded to an
      // even number because odd dimensions upset some pixel formats.
      '-vf', `scale=${DECODE_WIDTH}:-2`,
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ]);
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => errors.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(Buffer.concat(errors).toString('utf8').trim() || `ffmpeg exited ${code}`));
        return;
      }
      const data = Buffer.concat(chunks);
      // Scaled to a known width on the way out, so the shape is arithmetic
      // rather than an assumption.
      //
      // This used to assume 640, which is what Magpie's own snapshots happen
      // to be — so it worked on live events and silently rejected every other
      // image, including every one in a scan of stored pictures. An assumption
      // that holds for the case you tested is the worst kind.
      const width = DECODE_WIDTH;
      const height = data.length / (width * 3);
      if (!Number.isInteger(height) || height < 1) {
        reject(new Error(`decoded ${data.length} bytes, which is not ${width} pixels wide`));
        return;
      }
      resolve({ data, width, height });
    });
  });
}

/** Write a face crop as a JPEG, for the dashboard to show while naming it. */
function writeCrop(
  ffmpegPath: string,
  image: RgbImage,
  face: { x: number; y: number; width: number; height: number },
  file: string,
): Promise<void> {
  const margin = 0.3;
  const side = Math.round(Math.max(face.width, face.height) * (1 + margin));
  const left = Math.max(0, Math.round(face.x + face.width / 2 - side / 2));
  const top = Math.max(0, Math.round(face.y + face.height / 2 - side / 2));
  const width = Math.min(side, image.width - left);
  const height = Math.min(side, image.height - top);

  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24',
      '-s', `${image.width}x${image.height}`,
      '-i', 'pipe:0',
      '-vf', `crop=${width}:${height}:${left}:${top},scale=160:160`,
      '-frames:v', '1', file,
    ]);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
    child.stdin.on('error', () => undefined);
    child.stdin.end(Buffer.from(image.data));
  });
}

export default function create(): MagpiePlugin {
  return new FaceRecognitionPlugin();
}
