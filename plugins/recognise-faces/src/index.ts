import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  BoundingBox,
  DetectionEvent,
  MagpiePlugin,
  ObjectDetector,
  PluginHost,
  StreamSpec,
  VideoCamera,
  Zone,
} from '@magpie/sdk';
import { FaceRecogniser, type RgbImage } from './recogniser.js';
import {
  cropFromStream,
  cropFromJpeg,
  wholeFromStream,
  wholeFromJpeg,
  faceViewBox,
  headBox,
  LIVE_MARGIN,
  pickFullStream,
  type Box,
  type Crop,
} from './frames.js';
import {
  allFor,
  bestFor,
  iou,
  mergeSightings,
  SAME_BODY_IOU,
  jpegSize,
  toRgb,
  unletterbox,
  LOCATE_WIDTH,
  LOCATE_HEIGHT,
  tilesFor,
  unTile,
} from './locate.js';
import { WarmFrames, type WarmFrame } from './warm.js';
import { PlateReader } from './plateReader.js';
import {
  PLATE_AGREEMENT,
  agreedReading,
  agreementProgress,
  type PlateReading,
} from './plates.js';
import { PlateGallery, tidyName } from './plateGallery.js';
import { zoneVerdict } from './zones.js';
import { capFromSettings, DEFAULT_MAX_UNKNOWN, newestFirst } from './queue.js';
import {
  DEFAULT_THRESHOLD,
  bestMatch,
  isUsefulExample,
  similarity,
  LEARN_THRESHOLD,
  alignPhotos,
  removeExample,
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
  /** Which device to ask where things are, for events that carry no box. */
  detectorId?: string;
  /** Lowest confidence to accept when placing such an event in the frame. */
  locateMinScore?: number;
  /** How alike two faces must be to count as the same person. */
  threshold?: number;
  /**
   * Lowest detection confidence to consider a face at all.
   *
   * 0.8, not the 0.6 this started at. A car's front end is the most
   * face-like thing on a driveway — headlight, grille, fog light — and one
   * reached the naming queue at 0.70, while the two real faces from the same
   * camera scored 0.87 and 0.93. The gap between a face and a hatchback is
   * wide enough to sit in, so this sits in it.
   *
   * Three samples is thin evidence for a threshold, which is why it is an
   * add-on option rather than a constant: raise it if cars still get through,
   * lower it if people stop being noticed.
   */
  minScore?: number;
  /**
   * How many unnamed faces to keep.
   *
   * Worth raising before scanning stored footage, which can turn up far more
   * strangers at once than a day of live detection does, and worth putting
   * back afterwards: the cap is enforced every time a face is added, so a
   * list that has grown past a lowered cap is trimmed on the next detection.
   */
  maxUnknown?: number;
  /**
   * Keep a copy of every picture handed to the detector.
   *
   * Off by default, and worth turning on only while something is wrong. The
   * log can say a crop was 640x640 and held no face, but not whether the
   * head was in it, facing the camera, or sharp enough to be one — and three
   * releases were spent reasoning about geometry that a single look at the
   * picture would have settled. Written to `debug-faces` in the plugin's own
   * storage, oldest pruned past DEBUG_CROPS_KEPT.
   */
  debugCrops?: boolean;
  /**
   * Hold a connection to each camera open, keeping the newest frames.
   *
   * On unless explicitly turned off, because without it the face path is
   * close to useless: fetching a frame when an event arrives takes about
   * seven seconds on a 5120x1920 stream, and the person is no longer where
   * the detector saw them. Only keyframes are decoded, so the cost is a few
   * percent of a core per camera rather than a full decode. Turn it off if
   * that is still too much on your hardware — the direct grab remains as the
   * fallback, late frames and all.
   */
  warmFrames?: boolean;
  /**
   * Read licence plates off vehicles as well as faces off people.
   *
   * Off by default: it loads two more models and runs them on every vehicle
   * the camera reports, which on a road-facing camera is a great many.
   */
  readPlates?: boolean;
  /** Lowest detector score to treat as a plate. */
  plateMinScore?: number;
  /** Lowest character confidence to report a reading at all. */
  plateMinConfidence?: number;
  /**
   * How many frames of one event must read the same plate before Magpie
   * says so. 1 restores the pre-3.6.0 behaviour of believing a single
   * frame; see agreedReading for why 2 is the default.
   */
  plateAgreement?: number;
}

interface UnknownFace {
  id: string;
  eventId: string;
  cameraId: string;
  /**
   * When the person was there — the event's own time, not when the face was
   * cut out of the footage.
   *
   * Those are the same thing for a face found as it happens, and they are not
   * the same thing at all for a face found by scanning old footage. This is
   * what the queue is ordered and trimmed by, and what the dashboard shows, so
   * it has to be the time that means something to a person looking at it.
   */
  at: number;
  embedding: number[];
  /** Where the face crop was written, for the dashboard to show. */
  image: string;
  /**
   * The whole person the face was found in, written beside it.
   *
   * A face alone is often not enough to say who somebody is — at a distance,
   * at night, half-turned away, a hundred-pixel face could be any of several
   * people you know. What settles it is everything around it: height, build,
   * what they are wearing, how they stand, where in the garden they are. The
   * pixels for that were already in hand when the face was cut out of them,
   * and throwing them away made naming a face a guess.
   */
  scene?: string;
}

interface Store {
  people: Person[];
  unknown: UnknownFace[];
}

/** Events held while their footage is written. A busy street should not be
 *  able to grow this without bound. */
/** Snapshots are decoded to this width, whatever they were saved at. Faces
 *  smaller than a few dozen pixels across are not recognisable anyway, and a
 *  5120-wide frame would cost a great deal to decode for nothing. */
const DECODE_WIDTH = 640;

/** A person cut from a recorded frame is scaled to this width before being
 *  looked at. The crop is already just one person, so 640 pixels across them
 *  leaves a face of roughly a hundred — where a whole-frame snapshot left
 *  four. */
const CROP_WIDTH = 640;

/** How long an event waits for the footage covering it to be announced. The
 *  recorder notices a closed segment within five seconds and segments run
 *  tens of seconds, so a few minutes is generous; past that, nothing was
 *  recorded. */
const WAIT_FOR_FOOTAGE_MS = 3 * 60_000;

/** Smallest a face may be, as a fraction of the width of a crop that holds one
 *  person. A real head is around a quarter of it; this is well below that, and
 *  still far above the few per cent that noise produces. */
const MIN_FACE_FRACTION = 0.12;

/**
 * Smallest a person may be in the frame before it is worth looking for a
 * face in them at all, as a fraction of the frame's width.
 *
 * Four per cent. Under that there has never once been a face to find: the
 * head is a dozen real pixels, the crop blows it up to 640 across, and both
 * models then work on detail that the upscale invented rather than anything
 * the camera saw.
 *
 * The cost of letting them through is not a wasted run of the model, which
 * would be nothing. It is that the invented detail comes out as a perfectly
 * well-formed face embedding — a confident description of nobody — which
 * then gets compared against the household and occasionally lands near
 * somebody. A stranger three per cent of the frame wide was called Aji at
 * 46% this way. Nothing downstream can tell such a face from a real one,
 * because by the time it is 128 numbers it looks exactly like one, so the
 * only place to stop it is here, where the person's size is still known.
 */
const MIN_PERSON_FRACTION = 0.04;
/**
 * Smallest the head crop may be, in real pixels of the source frame, before
 * there is no point looking for a face in it.
 *
 * The crop is enlarged to {@link CROP_WIDTH} whatever its real size, so this
 * is really a ceiling on how much of what the models see was invented by the
 * upscale rather than seen by the camera. 320px is a shade under half of 640,
 * so the worst crop that gets through is enlarged a little over twice.
 *
 * Chosen to match what {@link MIN_PERSON_FRACTION} already allowed on an
 * ordinary 2560x1440 camera — four per cent of that frame is a body about
 * 102px wide, which works out at a head crop of roughly 314px — so nothing
 * that used to be rejected there is accepted now. What changes is the
 * panoramic camera, where the same fraction was eight per cent of a much
 * bigger picture and was rejecting head crops of 380px and more.
 *
 * The reason the old gate existed has not gone away: a crop enlarged from
 * nothing still produces a perfectly well-formed embedding of nobody, which
 * still occasionally lands near somebody in the household. This moves the
 * line to where the real detail actually runs out instead of lowering it.
 */
const MIN_HEAD_PIXELS = 320;


/** See FaceSettings.minScore: above a car's front end, below a real face. */
export const DEFAULT_MIN_SCORE = 0.8;

/** Which device to ask where things are, when the event does not say. */
const DEFAULT_DETECTOR = 'detector-onnx';
/**
 * Lowest detector confidence to accept as the thing the camera reported.
 *
 * It started at 0.3, reasoned out as: the camera has already decided a
 * person is there, so this is only being asked *where*, not whether. That
 * was wrong, and wrong in a familiar way — it is the 0.6 face threshold
 * that put a car's grille in the naming queue, one layer down. On the first
 * real walk the held frame turned out to contain nobody, and at 0.3 the
 * detector picked the bottom-left corner of the tarmac and called it a
 * person with a perfectly ordinary-looking box.
 *
 * The camera being sure is not evidence about *this frame*. If the person
 * is not in the picture, no threshold makes one appear, and a confident
 * crop of pavement is worse than no crop: it is what reaches the naming
 * queue and wastes the one thing the person has to do by hand.
 */
const DEFAULT_LOCATE_SCORE = 0.5;
/**
 * How many held frames to look through.
 *
 * Costs one run of the model each, on a detector that warms up in about
 * 200ms, and only for events that arrive without a box — so a few an hour,
 * not five a second. Cheap against the alternative of missing the walk.
 *
 * Six, which is every frame `WarmFrames` keeps, so this looks at all of them
 * rather than a third. It was 3 for no considered reason, and one evening
 * produced three person events in a row where the model found nobody above
 * 0.5 in the frames it was shown. Whether those were frames with nobody in
 * them or simply the wrong three of six is the question this answers: if the
 * misses turn into hits, looking harder is worth paying for; if they stay
 * misses, the problem is elsewhere and no number of frames will find it.
 *
 * The early exit at {@link LOCATE_ENOUGH} means a clear person still costs
 * one run, so the extra frames are only spent on the events that were
 * failing anyway.
 *
 * That test came back in 2.8.0 and the answer was neither: every log line
 * still said three, because `WarmFrames` would only hand back frames within
 * six seconds of the event and six keyframes span twenty. Six here was
 * always a ceiling, never a floor, and the reach underneath it was what
 * decided. Widening that reach is what made this number mean anything.
 */
const LOCATE_FRAMES = 12;

/**
 * How many placements the face hunt may try.
 *
 * Three, because the gain falls away fast and each one costs a crop and a
 * full recognition pass. The frames are ranked by how clearly a person is
 * in them, so the third is already a frame the detector was lukewarm about.
 */
const LOCATE_TRIES = 3;

/**
 * The most people in one frame to follow up.
 *
 * A doorway holds a family; a street holds a crowd, and a crowd at this
 * camera's distance is a row of smudges that the gates below would throw out
 * one at a time at the cost of a crop each. Four covers everyone who has ever
 * walked up this drive together and puts a ceiling on the rest.
 */
const LOCATE_SUBJECTS = 4;

/**
 * The most crops one event may pay for, across everybody in it.
 *
 * {@link LOCATE_TRIES} frames each of {@link LOCATE_SUBJECTS} people would be
 * twelve recognition passes for one event, which is how a fix for a missed
 * face turns into a pipeline that runs behind. Six is two good looks at a
 * couple, or one look at each of four — and the hunt stops at the first face
 * it can put a name to, so the full budget is only ever spent on the events
 * that were failing anyway.
 */
const LOCATE_BUDGET = 6;

/** One frame, and where in it somebody was found. */
interface Placement {
  box: BoundingBox;
  frame: WarmFrame;
  score: number;
  /** Which body this is a sighting of. Sightings of one person share it. */
  subject: number;
}
/** Good enough to stop looking at further frames. */
const LOCATE_ENOUGH = 0.7;

/**
 * How far from the event the frames searched actually reached.
 *
 * In the log because its absence cost a release. "Looked at 3 held frames"
 * reads like a camera with a long keyframe interval; it was in fact the
 * reach cutting six candidates down to three, and nothing in the line said
 * so. The span says which of the two it is without anyone having to guess.
 */
export function spanOf(frames: readonly WarmFrame[], atMs: number): string {
  if (frames.length === 0) return '(nothing was held near it)';
  const gaps = frames.map((frame) => (frame.at - atMs) / 1000);
  const show = (n: number): string => `${n >= 0 ? '+' : ''}${Math.round(n * 10) / 10}s`;
  return `(spanning ${show(Math.min(...gaps))} to ${show(Math.max(...gaps))})`;
}

/**
 * How many debug crops to keep.
 *
 * Enough to cover a walk past the camera and still be a folder someone can
 * look through, rather than one more thing that quietly fills a disk — which
 * is the mistake this whole episode started with.
 */
const DEBUG_CROPS_KEPT = 60;

/** The parts of an event that matter to a face: who to look at, when, and
 *  where in the frame. */
type FaceEvent = Pick<DetectionEvent, 'id' | 'cameraId' | 'startedAt' | 'box'> & {
  label?: string;
};

class FaceRecognitionPlugin implements MagpiePlugin {
  readonly id = 'recognise-faces';
  readonly name = 'Face Recognition';

  private recogniser?: FaceRecogniser;
  private ort?: Parameters<FaceRecogniser['load']>[0];
  private store: Store = { people: [], unknown: [] };
  private storePath = '';
  private storageDir = '';
  private settings: FaceSettings = {};

  /** Resolved once at load, so a bad value is complained about once rather
   *  than on every face. */
  private maxUnknown = DEFAULT_MAX_UNKNOWN;
  private host?: PluginHost;
  private unsubscribe: Array<() => void> = [];
  /** Held-open readers keeping a recent frame per camera. */
  private warm?: WarmFrames;
  private plates?: PlateReader;
  private plateNames?: PlateGallery;
  /** Every plate reading taken during an event, so frames can be compared. */
  private readings = new Map<string, PlateReading[]>();
  /** Events whose plate has been announced, so it is announced only once. */
  private announced = new Set<string>();
  /** Person events whose footage has not been written yet. */

  async onLoad(host: PluginHost): Promise<void> {
    this.host = host;
    this.settings = host.settings as FaceSettings;
    this.storageDir = host.storageDir;
    this.maxUnknown = capFromSettings(this.settings.maxUnknown, (why) => host.log.warn(why));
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
    this.announceKnownPeople();

    try {
      this.ort = (await import('onnxruntime-node')) as unknown as Parameters<
        FaceRecogniser['load']
      >[0];
    } catch {
      host.log.error('onnxruntime-node is not installed; face recognition cannot run');
      return;
    }

    const modelsDir = path.join(host.rootDir, 'models');
    this.recogniser = new FaceRecogniser({ modelsDir, minScore: this.settings.minScore ?? DEFAULT_MIN_SCORE });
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

    // Plates, if asked for. Loaded after faces and allowed to fail on its
    // own: a missing plate model should cost plate reading and nothing else,
    // where returning here would take face recognition down with it.
    if (this.settings.readPlates) {
      const plates = new PlateReader({
        modelsDir,
        ffmpegPath: host.config.ffmpegPath,
        minScore: this.settings.plateMinScore,
      });
      try {
        await plates.load(this.ort);
        this.plates = plates;
        this.plateNames = new PlateGallery(PlateGallery.fileIn(host.storageDir));
        await this.plateNames.load();
        host.log.info(
          `plate reading ready: ${this.plateNames.named.length} plate(s) named, ` +
            `${this.plateNames.unnamed.length} seen but not named`,
        );
      } catch (err) {
        host.log.error(
          `plate models could not be loaded (${(err as Error).message}). ` +
            'Run "npm run model:fetch -- --plate-detector" and "--plate-ocr". ' +
            'Face recognition is unaffected.',
        );
      }
    }

    host.log.info(
      `face recognition ready: ${this.store.people.length} person(s) known, ` +
        `${this.store.unknown.length} face(s) waiting to be named`,
    );

    // Snapshots, not frames: one look per event is enough to learn who it was.
    this.unsubscribe.push(
      host.on('event.end', ({ id }) => {
        this.readings.delete(id);
        this.announced.delete(id);
      }),
    );
    this.unsubscribe.push(
      host.on('event.new', (event) => {
        const vehicle = event.label === 'car' || event.label === 'vehicle';
        if (event.label !== 'person' && !(vehicle && this.plates)) return;
        // The camera has the frame we actually need, right now, at the
        // resolution it records in. Ask it first and ask it immediately:
        // every second that passes is a second the person keeps walking.
        void this.examineLive(event);
      }),
    );

    if (this.settings.warmFrames === false) {
      // Said out loud, because the whole point of turning this off is to
      // measure what changes, and a silent switch is one you cannot trust
      // you actually flipped.
      host.log.info('not holding camera frames, so faces will be cut from a frame fetched seconds late');
    }
    if (this.settings.warmFrames !== false) {
      this.warm = new WarmFrames({
        ffmpegPath: host.config.ffmpegPath,
        // Debug, not warn: a reader that drops is not an incident. The
        // direct grab still answers, and the reader retries by itself.
        onProblem: (cameraId, why) => host.log.debug(`warm reader for ${cameraId}: ${why}`),
      });
      // Cameras are provided by other plugins, which may not have registered
      // theirs by the time this one loads. So open the readers now for
      // whatever exists, and again whenever the set of devices changes.
      this.unsubscribe.push(host.on('devices.changed', () => void this.openWarmReaders()));
      void this.openWarmReaders();
    }
  }

  /**
   * Open a held connection to every configured camera's full stream.
   *
   * Idempotent, because it runs on every device change. Eager rather than
   * on first sighting: a reader started by the event that needed it is a
   * reader that was not there when it mattered, and the first person of the
   * day is as worth recognising as the tenth.
   */
  private async openWarmReaders(): Promise<void> {
    const host = this.host;
    const warm = this.warm;
    if (!host || !warm) return;
    for (const camera of host.config.cameras) {
      if (camera.enabled === false) continue;
      const device = host.getDevice<VideoCamera>(camera.id);
      if (!device?.getStreams) continue;
      let stream: StreamSpec | undefined;
      try {
        stream = pickFullStream(await device.getStreams());
      } catch (err) {
        host.log.debug(`could not ask ${camera.id} for its streams: ${(err as Error).message}`);
        continue;
      }
      if (!stream) continue;
      const already = warm.cameras.includes(camera.id);
      warm.ensure(camera.id, stream);
      if (!already) {
        host.log.info(`holding a frame from ${camera.id} ${describeStream(stream)}, for faces`);
      }
    }
  }

  async onUnload(): Promise<void> {
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
    this.warm?.stopAll();
    this.warm = undefined;
    await this.save();
  }

  /**
   * Go and get a full-resolution frame from the camera as the event opens.
   *
   * The detection box says where in the frame to look, and the camera is
   * asked for that frame directly rather than for the copy of it that may or
   * may not be on a disk somewhere. A face that was five pixels across in the
   * substream is a hundred here, which is the difference between a detector
   * that finds nothing and one that works.
   */
  /**
   * Find the thing the camera saw, in the frames we already hold.
   *
   * Only for events that arrive without a box, which in practice means
   * events from the camera's own AI. Several frames rather than one,
   * because only keyframes are kept and a person walking past is in some of
   * them and not others; the best-scoring frame wins and is the one cropped
   * from, so the picture searched and the picture cut are the same picture.
   *
   * Returns nothing if no frame holds a convincing person. That is the
   * honest answer, and a missing face is better than a face made of tarmac.
   */
  /**
   * The zones drawn on a camera, read fresh every time.
   *
   * Not cached on purpose. The Zones tab edits `host.config` in place, so
   * reading it per event means a polygon moved in the browser takes effect
   * on the next person rather than on the next restart — which is the only
   * way anybody can tell whether they have drawn it in the right place.
   */
  private cameraZones(cameraId: string): Zone[] | undefined {
    return this.host?.config.cameras.find((camera) => camera.id === cameraId)?.zones;
  }

  private async locate(
    event: FaceEvent,
    frames: readonly WarmFrame[],
  ): Promise<Placement[]> {
    const host = this.host;
    if (!host) return [];

    const detectorId = this.settings.detectorId ?? DEFAULT_DETECTOR;
    const detector = host.getDevice<ObjectDetector>(detectorId);
    if (!detector?.detect) throw new Error(`no detector called ${detectorId}`);

    // An event with no label at all is not something the detector can be
    // asked about; person is both the overwhelming case and the only one
    // the face path has any use for.
    const label = event.label ?? 'person';
    const floor = this.settings.locateMinScore ?? DEFAULT_LOCATE_SCORE;
    const placed: Placement[] = [];
    let looked = 0;
    /** Frames that held at least one clear person. Bounds the search. */
    let framesSure = 0;
    // For the log: frame scarcity and frame *resolution* are different
    // problems with the same symptom, and the line could not tell them
    // apart until it said how the frame had been cut up.
    let slices = 1;

    for (const frame of frames) {
      const size = jpegSize(frame.jpeg);
      if (!size) continue;
      looked += 1;

      // Sliced, where the frame is too wide to survive being squeezed into
      // the detector's square. A near-square frame yields one full-frame
      // tile, so this is the old single pass for cameras that never needed
      // it, and three passes for the panoramic one that did.
      const tiles = tilesFor(size.width, size.height);
      slices = tiles.length;
      const sightings: { box: BoundingBox; score: number }[] = [];

      for (const tile of tiles) {
        const whole = tiles.length === 1;
        const rgb = await toRgb({
          ffmpegPath: host.config.ffmpegPath,
          jpeg: frame.jpeg,
          tile: whole ? undefined : tile,
        });
        const results = await detector.detect({
          rgb,
          width: LOCATE_WIDTH,
          height: LOCATE_HEIGHT,
          labels: [label],
        });

        // Everyone in the slice, not just whoever scored highest. The box
        // the detector is surest about belongs to whoever is biggest and
        // least occluded, which says nothing about who is facing the lens.
        for (const hit of allFor(results, label, floor)) {
          // Back to the whole frame's coordinates before anything compares
          // two sightings: a box from the third slice means nothing next to
          // one from the first until both are in the same space.
          const box = whole
            ? unletterbox(hit.box, size.width, size.height)
            : unTile(hit.box, tile, size.width, size.height);
          sightings.push({ box, score: hit.score });
        }
      }

      // One entry per body. Slices overlap, so somebody on a seam is in this
      // list twice, and two crops of one person is two wasted passes.
      const people = mergeSightings(sightings).slice(0, LOCATE_SUBJECTS);
      for (const person of people) {
        placed.push({ box: person.box, frame, score: person.score, subject: -1 });
      }
      if (people.some((person) => person.score >= LOCATE_ENOUGH)) framesSure += 1;

      // No point paying for more frames once enough are clearly right.
      //
      // Enough rather than one: until 2.11.0 this stopped at the first
      // confident frame, which made the alternatives the face hunt now
      // wants impossible to have. The cost is bounded the same way — a
      // clear person still stops the loop, just a couple of frames later.
      //
      // Counted in frames, not placements: a frame holding three people
      // would otherwise fill this quota by itself and end the search after
      // one frame, which is the opposite of what a group needs.
      if (framesSure >= LOCATE_TRIES) break;
    }

    placed.sort((a, b) => b.score - a.score);
    const best = placed[0];

    if (!best) {
      // Worth saying: this is the difference between "nobody walked past"
      // and "somebody did and we could not see them", and only the log can
      // tell them apart afterwards.
      host.log.debug(
        `looked at ${looked} held frame(s) for ${event.cameraId} ` +
          `${spanOf(frames, event.startedAt)} in ${slices} slice(s) each ` +
          `and found no ${label} above ${floor}`,
      );
      return [];
    }

    // Which sightings are the same person seen in different frames.
    //
    // Strongest first, so a subject is founded by the clearest view of it and
    // the rest of that person's frames attach to it. People walking together
    // stand apart in the frame, so overlap separates them; the same person a
    // second later has barely moved, so overlap joins them.
    const subjects: BoundingBox[] = [];
    for (const placement of placed) {
      let subject = subjects.findIndex((box) => iou(box, placement.box) >= SAME_BODY_IOU);
      if (subject < 0) {
        subject = subjects.length;
        subjects.push(placement.box);
      }
      placement.subject = subject;
    }

    // What order to work through them in, which differs by what is being
    // looked for.
    //
    // People: round robin — the best view of each person before the
    // second-best view of any of them. Everybody gets looked at before
    // anybody gets looked at twice, which is the whole point.
    //
    // Vehicles: one car at a time, every frame of it together. A plate has
    // to be read the same way twice before Magpie will say it, and two
    // readings only agree when they are of the same car, so interleaving
    // cars would hand each of them single frames that can never agree. The
    // gain here is the second car rather than the second look: a drive with
    // two cars in it used to have one plate read and the other ignored.
    const byRank: Placement[] = [];
    for (let rank = 0; ; rank += 1) {
      const round = subjects
        .map((_, subject) => placed.filter((p) => p.subject === subject)[rank])
        .filter((p): p is Placement => Boolean(p));
      if (!round.length) break;
      byRank.push(...round);
    }
    const order =
      label === 'person'
        ? byRank
        : subjects.flatMap((_, subject) => placed.filter((p) => p.subject === subject));

    const gap = Math.round((best.frame.at - event.startedAt) / 100) / 10;
    host.log.info(
      `placed ${subjects.length === 1 ? `the ${label}` : `${subjects.length} ${label}s`} ` +
        `on ${event.cameraId} at ${Math.round(best.score * 100)}%, ` +
        `on the frame ${gap >= 0 ? '+' : ''}${gap}s from the event ` +
        `(of ${looked} looked at in ${slices} slice(s) each, ${placed.length} sighting(s) ` +
        `of ${subjects.length} body(s), following up ${Math.min(order.length, LOCATE_BUDGET)})`,
    );
    return order.slice(0, LOCATE_BUDGET);
  }

  private async examineLive(event: FaceEvent): Promise<void> {
    if (!this.host) return;

    const camera = this.host.getDevice<VideoCamera>(event.cameraId);
    if (!camera?.getStreams) {
      this.host.log.debug(`${event.cameraId} provides no streams to grab a frame from`);
      return;
    }

    let stream: StreamSpec | undefined;
    try {
      stream = pickFullStream(await camera.getStreams());
    } catch (err) {
      this.host.log.debug(`could not ask ${event.cameraId} for its streams: ${(err as Error).message}`);
      return;
    }
    if (!stream) return;


    // A frame already in hand, from as near the detection as one was kept.
    //
    // Nearest rather than newest: detection runs a few seconds behind the
    // camera, so by the time an event is announced the moment worth looking
    // at is already in the past. Fetching one instead takes about seven
    // seconds on this stream, which is why that path is now the fallback and
    // not the way it is normally done.
    let warm = this.warm?.nearest(event.cameraId, event.startedAt);
    const ffmpegPath = this.host.config.ffmpegPath;

    // Where in the frame to look.
    //
    // Events from Magpie's own detector carry a box. Events from the
    // camera's own AI do not: Reolink says that a person is there and when,
    // but not where. So the box is worked out here instead, on the held
    // frame, which is both current and full resolution — a better picture to
    // search than the sub stream, and it costs one run of the model per
    // event rather than five a second for ever.
    let box = event.box;
    // Every frame the person was placed in, best first, for the face hunt to
    // work down. Empty when the event carried its own box.
    let placements: Placement[] = [];
    if (!box) {
      const candidates =
        this.warm?.nearestMany(event.cameraId, event.startedAt, LOCATE_FRAMES) ?? [];
      placements = await this.locate(event, candidates).catch((err: Error) => {
        this.host?.log.debug(
          `could not place the ${event.label ?? 'person'} on ${event.cameraId}: ${err.message}`,
        );
        return [];
      });
      const found = placements[0];
      if (found) {
        box = found.box;
        // Crop from the frame the person was actually found in, not from
        // whichever happened to be nearest the clock.
        warm = found.frame;
      }
    }
    // The frame, whole, to be the event's picture.
    //
    // It is typically several seconds before the camera got round to
    // mentioning anybody. The core grabs a live still when an event arrives
    // and that still is reliably too late — an empty driveway where somebody
    // had just been.
    //
    // This sits above the box check on purpose. 2.3.1 put it below, inside
    // the crop, so an event whose person could not be placed emitted
    // nothing and fell back to the late live grab: three events in one
    // evening came out as pictures of nobody. Whether the model found a
    // person in the frame has no bearing on whether the frame is a better
    // picture than one taken five seconds afterwards. It always is.
    //
    // Where a person was placed, `warm` is already the frame they were
    // placed in rather than whichever was nearest the clock, so preferring
    // the located frame costs nothing and happens by itself.
    if (warm) {
      this.host.emit('event.snapshot', {
        eventId: event.id,
        cameraId: event.cameraId,
        jpeg: warm.jpeg,
        at: warm.at,
      });
    }

    if (!box) {
      // Said out loud, because this is the one way a person event can go
      // past without a single line about it. One walk produced five events
      // and only one live frame, and silence here is why that took a round
      // trip to notice.
      this.host.log.debug(`no box on ${event.id}, so there is nowhere to crop`);
      return;
    }

    // Every placement, best first, until one yields a face.
    //
    // A walk past the drive gives several keyframes. The person detector
    // scores them by how clearly somebody is there, which is not the same
    // question as whether their face is visible: the clearest person is
    // often mid-stride, looking away. Before 2.11.0 Magpie cropped the
    // highest-scoring frame, found no face, and stopped — with two perfectly
    // good frames of the same person still in hand.
    //
    // Stops at the first frame that yields a face *for that person*, so one
    // person alone still costs one crop and one pass — but a group is worked
    // through until everybody in it has been accounted for. See the loop.
    let tries: Array<{
      box: BoundingBox;
      frame: WarmFrame | undefined;
      score: number;
      subject: number;
    }> =
      placements.length
      ? placements
      : [{ box, frame: warm, score: 0, subject: 0 }];

    // A plate has to be read the same way twice before Magpie will say it,
    // so one frame is not a reduced chance of a plate — it is no chance at
    // all. Placements are only built when the event arrived without a box;
    // an event that brought its own would otherwise be handed a single
    // frame and could never agree with itself. Same box, several frames:
    // the car has not moved much, and the plate is legible in some of them
    // and not others, which is the whole point.
    if (event.label !== 'person' && this.plates && tries.length < 2) {
      const frames = this.warm?.nearestMany(event.cameraId, event.startedAt, LOCATE_FRAMES) ?? [];
      if (frames.length > 1) {
        tries = frames
          .slice(0, LOCATE_TRIES)
          .map((frame) => ({ box, frame, score: 0, subject: 0 }));
      }
    }
    // Who has already been accounted for.
    //
    // Per body, not per event. Until 3.8.0 the first face found ended the
    // whole hunt, which is correct for one person walking up and wrong for
    // every other case: on 1 January 2027 a family of three walked up the
    // drive, and even with all three located, naming any one of them would
    // have stopped Magpie looking at the other two. Further frames of
    // somebody already recognised are the thing worth skipping; further
    // people are the thing worth paying for.
    const done = new Set<number>();
    const bodies = new Set(tries.map((attempt) => attempt.subject)).size;
    for (let i = 0; i < tries.length; i += 1) {
      const attempt = tries[i]!;
      if (done.has(attempt.subject)) continue;
      const got =
        event.label === 'person'
          ? await this.attemptFace(event, attempt.box, attempt.frame, stream, ffmpegPath)
          : attempt.frame
            ? await this.attemptPlate(event, attempt.box, attempt.frame)
            : false;
      if (got) {
        done.add(attempt.subject);
        if (done.size >= bodies) return;
        continue;
      }
      if (i + 1 < tries.length) {
        // Named for what was being looked for, because "no face" on a car
        // event is the kind of log line that sends somebody debugging the
        // wrong half of this plugin.
        const sought = event.label === 'person' ? 'face' : 'plate';
        this.host.log.debug(
          `no ${sought} from that frame for ${event.id}; ` +
            `trying the next of ${tries.length} placement(s)`,
        );
      }
    }
  }

  /**
   * Crop one placement's head and ask who it is.
   *
   * Split out of {@link examineLive} in 2.11.0 so it can be called more than
   * once. Returns whether a face was found and handled, which is the whole
   * point: the frame with the clearest *person* is not the frame with the
   * clearest *face*, and until now Magpie committed to the first and never
   * looked at the second.
   */
  /**
   * Read the plate on a vehicle that has just been placed in a frame.
   *
   * Mirrors attemptFace, and returns true when it got something worth
   * keeping, so the caller stops working down its placements. A vehicle
   * often appears in several held keyframes and the plate is legible in
   * only some of them — the clearest view of a car is not the same question
   * as the clearest view of its plate.
   */
  private async attemptPlate(
    event: FaceEvent,
    box: BoundingBox,
    frame: WarmFrame,
  ): Promise<boolean> {
    const host = this.host;
    if (!host || !this.plates?.ready || !this.ort) return false;

    // Somewhere worth reading a plate, as the zones drawn on this camera
    // define it. Faces have consulted the zones since 2.12.0; plates never
    // did, so every vehicle anywhere in a 180-degree view got two model
    // runs. On 1 January three car events fired with nothing in the drive
    // at all — a change in the light re-triggering the camera's AI on cars
    // parked across the green — and each one was read three times over,
    // returning "16D21", "18B115" and "G8DJ1" at 7 to 12%. A vehicle whose
    // plate is not facing the camera still has something plate-shaped on
    // it, and the detector is happy to score a badge at 70%.
    //
    // Checked before the crop rather than after, because the whole value
    // of the polygon is that it answers the question without loading a
    // model. A camera with no zones, or none that mention vehicles, is
    // unaffected: zoneVerdict allows everything in that case.
    const verdict = zoneVerdict(box, this.cameraZones(event.cameraId), event.label ?? 'car');
    if (!verdict.allowed) {
      host.log.debug(
        `not reading a plate on ${event.id}: ${verdict.why ?? 'it is outside every zone'}`,
      );
      return false;
    }

    const size = jpegSize(frame.jpeg);
    if (!size) return false;

    let reading;
    try {
      reading = await this.plates.read(frame.jpeg, size, box, this.ort);
    } catch (err) {
      host.log.debug(`plate pass failed on ${event.id}: ${(err as Error).message}`);
      return false;
    }
    if (!reading) {
      host.log.debug(`no plate found on ${event.id}`);
      return false;
    }

    const floor = this.settings.plateMinConfidence ?? 0.4;
    const needed = Math.max(1, Math.round(this.settings.plateAgreement ?? PLATE_AGREEMENT));

    // Every reading is kept, not just the best one: agreement between
    // frames is the evidence, and only comparing against the best so far
    // throws away the frame that would have disagreed.
    const seen = this.readings.get(event.id) ?? [];
    seen.push(reading);
    this.readings.set(event.id, seen);

    host.log.info(
      `plate on ${event.cameraId}: ${reading.text} ` +
        `(${Math.round(reading.confidence * 100)}% on its weakest character, ` +
        `plate found at ${Math.round(reading.found * 100)}%)`,
    );

    // Announced once per event. Later frames still go into the record above,
    // so the log shows every look Magpie had at the car.
    if (this.announced.has(event.id)) return true;

    const agreed = agreedReading(seen, floor, needed);
    if (!agreed) {
      const progress = agreementProgress(seen, floor);
      host.log.debug(
        progress
          ? `holding ${progress.text}: read ${progress.seen} time(s), ` +
            `${needed} needed before Magpie will call it that`
          : `not announcing ${reading.text}: below the ${floor} confidence floor`,
      );
      return false;
    }
    this.announced.add(event.id);

    // Recorded before it is announced, so the gallery knows about a plate
    // the moment it is first seen — you cannot name one that was never
    // written down, and the first sighting is usually the one worth naming.
    const name = await this.plateNames
      ?.seen(agreed.text, agreed.confidence, frame.at)
      .catch((err: Error) => {
        host.log.warn(`could not record plate ${agreed.text}: ${err.message}`);
        return undefined;
      });

    if (name) host.log.info(`${agreed.text} is ${name}`);

    host.emit('plate.read', {
      cameraId: event.cameraId,
      eventId: event.id,
      text: agreed.text,
      confidence: agreed.confidence,
      name,
      at: frame.at,
    });
    return true;
  }

  private async attemptFace(
    event: FaceEvent,
    box: BoundingBox,
    warm: WarmFrame | undefined,
    stream: StreamSpec,
    ffmpegPath: string,
  ): Promise<boolean> {
    if (!this.host) return false;

    // Too far away to have a face, so do not invent one.
    //
    // Measured in real pixels where the frame's size is known, because a
    // fraction of the frame's width is not a fact about the person. This
    // camera records 5120 across: four per cent of it is a body 205px wide
    // and a head crop of nearly 400px, which is a real picture of a real
    // face, and the gate was throwing it away. The same four per cent on a
    // 2560-wide camera is half that and genuinely nothing. One number cannot
    // mean both, and the one that matters downstream is how much the crop
    // has to be enlarged to fill {@link CROP_WIDTH} — so that is what this
    // asks about now. See {@link MIN_HEAD_PIXELS}.
    const head = headBox(box);
    const frameHeight = warm ? (jpegSize(warm.jpeg)?.height ?? 0) : 0;
    const headPixels = frameHeight
      ? Math.round(Math.min(1, head.height * (1 + 2 * LIVE_MARGIN)) * frameHeight)
      : 0;
    if (headPixels) {
      if (headPixels < MIN_HEAD_PIXELS) {
        this.host.log.debug(
          `nobody to recognise on ${event.id}: the head crop would be ` +
            `${headPixels}px of real picture, under ${MIN_HEAD_PIXELS}px ` +
            `(the person is ${(box.width * 100).toFixed(1)}% of the frame wide)`,
        );
        return false;
      }
    } else if (box.width < MIN_PERSON_FRACTION) {
      // No frame in hand to measure, so fall back to the old fraction. It is
      // the wrong unit, but wrong and strict beats unbounded.
      this.host.log.debug(
        `nobody to recognise on ${event.id}: the person is ` +
          `${(box.width * 100).toFixed(1)}% of the frame wide, under ` +
          `${MIN_PERSON_FRACTION * 100}% (no held frame to measure in pixels)`,
      );
      return false;
    }

    // Somewhere worth looking, as the zones drawn on this camera define it.
    //
    // After the distance gate rather than before it, so the log says "too
    // far" for somebody too far away in the drive, which is a different
    // problem from somebody on the road.
    const verdict = zoneVerdict(box, this.cameraZones(event.cameraId), event.label ?? 'person');
    if (!verdict.allowed) {
      this.host.log.debug(
        `not looking for a face on ${event.id}: ${verdict.why ?? 'they are outside every zone'}`,
      );
      return false;
    }

    let image: Crop;
    let from: string;
    if (warm) {
      try {
        image = await cropFromJpeg({ ffmpegPath, jpeg: warm.jpeg, box: head, width: CROP_WIDTH });
      } catch (err) {
        this.host.log.debug(`could not crop the held frame for ${event.id}: ${(err as Error).message}`);
        return false;
      }
      from = 'the camera';

      if (this.settings.debugCrops) {
        try {
          await this.keepDebugCrop(
            event,
            await wholeFromJpeg({ ffmpegPath, jpeg: warm.jpeg, width: CROP_WIDTH }),
            'whole-frame',
          );
        } catch (err) {
          this.host.log.debug(`no whole frame for ${event.id}: ${(err as Error).message}`);
        }
      }
    } else {
      try {
        image = await cropFromStream({
          ffmpegPath,
          url: stream.url,
          transport: stream.transport,
          box: head,
          width: CROP_WIDTH,
        });
      } catch (err) {
        // Redacted upstream, so this cannot publish the camera password.
        this.host.log.debug(`no live frame for ${event.id}: ${(err as Error).message}`);
        return false;
      }
      from = 'a fetched frame';
      if (this.settings.debugCrops) {
        try {
          const whole = await wholeFromStream({
            ffmpegPath,
            url: stream.url,
            transport: stream.transport,
            width: CROP_WIDTH,
          });
          await this.keepDebugCrop(event, whole, 'whole-frame');
        } catch (err) {
          this.host.log.debug(`no whole frame for ${event.id}: ${(err as Error).message}`);
        }
      }
    }

    // What the crop was cut from, out of what, and from when.
    //
    // A face forty pixels wide can mean the subject was far away or that the
    // frame came from the small stream, and the two need opposite fixes. The
    // frame size settles it; the box and the stream's own flags say whether
    // the right picture was asked for in the first place. Guessing between
    // these cost two releases.
    //
    // The offset is here because guessing about *time* cost three more: a
    // crop at the right coordinates of the wrong second is empty and looks
    // perfectly sane. Signed on purpose — a frame from before the event is
    // the normal and wanted case, and only the size of the number is cause
    // for concern.
    const when = warm
      ? `held frame ${offsetFrom(event.startedAt, warm.at)} (${this.warm?.heldFor(event.cameraId) ?? 0} kept)`
      : 'fetched now, so seconds late';
    this.host.log.debug(
      `live frame for ${event.id}: source ${image.source ?? 'unknown'}, ` +
        `stream ${describeStream(stream)}, ${when}, ` +
        `person ${describeBox(box)}, head ${describeBox(head)}`,
    );

    return await this.consider(event, image, MIN_FACE_FRACTION, from);
  }

  /**
   * Keep a copy of the picture the detector was given.
   *
   * Only when `debugCrops` is set. The filename carries the time, the event
   * and which of the three sources it came from, because the interesting
   * comparison is usually the same event seen live and in the recording.
   */
  private async keepDebugCrop(
    event: FaceEvent,
    image: RgbImage,
    source: string,
  ): Promise<void> {
    if (!this.host) return;
    const dir = path.join(this.storageDir, 'debug-faces');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const where = source.replace(/[^a-z0-9]+/gi, '-');
    const file = path.join(dir, `${stamp}-${event.id.slice(0, 8)}-${where}.jpg`);
    try {
      await mkdir(dir, { recursive: true });
      await writeScene(this.host.config.ffmpegPath, image, file);
      // Oldest first by name, because the stamp sorts lexicographically.
      const kept = (await readdir(dir)).filter((n) => n.endsWith('.jpg')).sort();
      for (const stale of kept.slice(0, Math.max(0, kept.length - DEBUG_CROPS_KEPT))) {
        await rm(path.join(dir, stale), { force: true });
      }
    } catch (err) {
      // Never let instrumentation break the thing it is instrumenting.
      this.host.log.debug(`could not keep a debug crop for ${event.id}: ${(err as Error).message}`);
    }
  }

  /**
   * Find the faces in one picture and either greet them or queue them.
   *
   * Shared by all three ways a picture arrives — a live snapshot, the
   * recording behind it, and a scan of old footage — so a face found by any of
   * them is treated the same way. The duplicate check in `remember` is what
   * keeps the same person arriving twice from the snapshot and the recording
   * from becoming two entries to name.
   */
  private async consider(
    event: FaceEvent,
    image: RgbImage,
    minFaceFraction = 0,
    source = 'image',
  ): Promise<boolean> {
    if (!this.recogniser?.ready || !this.ort || !this.host) return false;

    // Before the detector runs, so a picture is kept even if recognition
    // throws — which is exactly the case you would most want to look at.
    if (this.settings.debugCrops) await this.keepDebugCrop(event, image, source);

    let faces;
    let light;
    try {
      const pass = await this.recogniser.recognise(image, this.ort);
      faces = pass.faces;
      light = pass.light;
    } catch (err) {
      this.host.log.debug(`face recognition failed on ${event.id}: ${(err as Error).message}`);
      return false;
    }

    // Every attempt says what it looked at and what it got.
    //
    // The silence here is why this feature was unexplainable for days. A pass
    // that found nothing returned without a word, so a list that stayed empty
    // and a pipeline that was never running at all produced identical logs —
    // and there was no way to tell which picture, at which size, from which
    // source, the detector had actually been given.
    // The light is in this line because a night-time `0 face(s)` has two
    // opposite causes and the line could not tell them apart. A face in
    // shadow reads as a narrow range low down; a face the infrared has burnt
    // out reads as a high mean with a share clipped at white. The first is
    // worth more code. The second is only ever fixed at the camera.
    const howMany = faces.length === 0 ? 'no faces' : `${faces.length} face(s)`;
    const unaligned = faces.filter((face) => !face.aligned).length;
    this.host.log.debug(
      `face pass on ${event.id} from ${source}: ` +
        `${image.width}x${image.height}, ${light}, ${howMany}` +
        (unaligned ? ` (${unaligned} without usable landmarks)` : ''),
    );

    if (minFaceFraction > 0) {
      const floor = image.width * minFaceFraction;
      const kept = faces.filter((face) => face.width >= floor);
      if (kept.length !== faces.length) {
        // Named, because "under 77px" without saying what it actually was
        // leaves you unable to tell a hedge from a real face that missed the
        // floor by two pixels — and the fix for those differs.
        // With position, because a tight crop of a head should hold a face
        // filling most of it. A small patch low in a corner is foliage; one
        // the right size in the top middle is a face that missed the floor.
        const sizes = faces
          .filter((face) => face.width < floor)
          .map(
            (face) =>
              `${Math.round(face.width)}px at ` +
              `${Math.round(face.x)},${Math.round(face.y)}`,
          )
          .join(', ');
        this.host.log.debug(
          `ignored ${faces.length - kept.length} face-shaped patch(es) on ${event.id}: ` +
            `${sizes} wide, against a floor of ${Math.round(floor)}px`,
        );
      }
      faces = kept;
    }

    // False, so the caller can try the next frame it has in hand. This is
    // the signal the whole multi-frame hunt turns on: no face here is not
    // the same as no face anywhere.
    if (!faces.length) return false;

    const threshold = this.settings.threshold ?? DEFAULT_THRESHOLD;
    for (const face of faces) {
      const match = bestMatch(face.embedding, this.store.people, threshold);

      if (match) {
        this.host.log.info(
          `${match.person.name} on ${event.cameraId} (${(match.similarity * 100).toFixed(0)}%)`,
        );
        // Out loud, where the rest of Magpie can hear it. Until 2.2.0 the
        // line above was the whole of it: the name reached a log file and
        // stopped there, so the house could be told somebody was at the door
        // and never who.
        this.host.emit('face.recognised', {
          cameraId: event.cameraId,
          eventId: event.id,
          personId: match.person.id,
          name: match.person.name,
          similarity: match.similarity,
          at: Date.now(),
        });
        // A confident sighting in different conditions is worth remembering.
        //
        // Confident meaning LEARN_THRESHOLD, not merely past the threshold
        // for saying the name. Six rounds of remembering whatever had just
        // scraped in is what turned one man's gallery into a net that caught
        // a stranger at the end of the drive; the examples it had taught
        // itself resembled each other at 0.12 to 0.55. A name spoken wrongly
        // is an annoyance that passes. An example kept wrongly is permanent
        // and makes the next mistake easier.
        if (match.similarity >= LEARN_THRESHOLD && isUsefulExample(face.embedding, match.person)) {
          match.person.embeddings.push(face.embedding);
          await this.keepLearnedPhoto(match.person, image, face);
          await this.save();
        }
        continue;
      }

      // Nobody matched. Said just as loudly, because at two in the morning
      // this is the one worth waking up for.
      this.host.emit('face.unknown', {
        cameraId: event.cameraId,
        eventId: event.id,
        at: Date.now(),
      });
      await this.remember(event, face.embedding, image, face);
    }

    return true;
  }

  /** Keep an unrecognised face so it can be named later. */
  private async remember(
    event: FaceEvent,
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
    const scene = path.join(facesDir, `${id}-scene.jpg`);

    const ffmpegPath = this.host.config.ffmpegPath;
    try {
      await writeFaceCrop(ffmpegPath, image, face, file);
    } catch {
      return;
    }
    // The wider picture is a nicety, so a failure here loses the context and
    // not the face.
    const sceneWritten = await writeScene(ffmpegPath, image, scene).then(
      () => true,
      () => false,
    );

    this.store.unknown.push({
      id,
      eventId: event.id,
      cameraId: event.cameraId,
      at: event.startedAt,
      embedding,
      image: file,
      ...(sceneWritten ? { scene } : {}),
    });
    const { kept, evicted } = newestFirst(this.store.unknown, this.maxUnknown);
    this.store.unknown = kept;
    for (const face of evicted) await this.discard(face);
    await this.save();
  }

  /**
   * Remove the pictures held for a face that is leaving the queue.
   *
   * Nothing did this before, so every face Magpie had ever shown was still on
   * the disk: the ones deleted unseen, the ones given a name, and the ones
   * that simply fell off the end of a forty-long queue. The screen said
   * "photographs of people, kept on this machine until you name or delete
   * them" and the first half of that was true.
   *
   * It matters most for the ones that were named. A person is kept as numbers
   * — the embedding is what matching uses — precisely so that knowing who
   * somebody is does not mean keeping a photograph of them. Leaving the
   * photograph behind gave away the whole point.
   */
  /**
   * Keep the crop a person was named from, and drop the wider scene.
   *
   * The file is moved out of the unknown queue's directory into the person's
   * own, so that the queue's own housekeeping — which deletes crops as faces
   * fall off the end — can never take a picture that is now somebody's.
   */
  private async keepPhoto(person: Person, face: UnknownFace): Promise<void> {
    // The scene goes regardless: it is there to help you recognise a
    // stranger, and once you have, it is just a photograph of your garden.
    if (face.scene) await rm(face.scene, { force: true }).catch(() => undefined);
    if (!face.image) return;

    const dir = path.join(this.storageDir, 'people', person.id);
    const kept = path.join(dir, `${face.id}.jpg`);
    try {
      await mkdir(dir, { recursive: true });
      await rename(face.image, kept);
    } catch {
      // A move across devices, or a crop already gone. Either way the name
      // is what matters and it is already recorded.
      await rm(face.image, { force: true }).catch(() => undefined);
      return;
    }

    // Against the example it belongs to, not on the end of a separate list.
    // The caller has just pushed the embedding, so that is the last one.
    alignPhotos(person);
    person.photos![person.embeddings.length - 1] = kept;
  }

  /**
   * Keep a picture of a face Magpie recognised and chose to learn from.
   *
   * Examples added this way used to be invisible. Aji's gallery held six and
   * showed none, so there was no way to notice that five of them had been
   * taught to it by its own mistakes until the man was being seen in
   * strangers. An example you cannot look at is an example you cannot
   * correct.
   *
   * Best effort: a picture that cannot be written leaves a null, and the
   * example still counts. Losing the thumbnail is a nuisance; refusing to
   * learn because of it would be a worse trade.
   */
  private async keepLearnedPhoto(
    person: Person,
    image: RgbImage,
    face: { x: number; y: number; width: number; height: number },
  ): Promise<void> {
    if (!this.host) return;
    alignPhotos(person);
    const index = person.embeddings.length - 1;
    const dir = path.join(this.storageDir, 'people', person.id);
    const file = path.join(dir, `${randomUUID()}.jpg`);
    try {
      await mkdir(dir, { recursive: true });
      await writeFaceCrop(this.host.config.ffmpegPath, image, face, file);
      person.photos![index] = file;
    } catch (err) {
      this.host.log.debug(
        `kept an example of ${person.name} with no picture: ${(err as Error).message}`,
      );
    }
  }

  private async discard(face: UnknownFace): Promise<void> {
    for (const file of [face.image, face.scene]) {
      if (!file) continue;
      await rm(file, { force: true }).catch(() => undefined);
    }
  }

  private registerRoutes(host: PluginHost): void {
    host.route('GET', '/people', async () => ({
      body: {
        enabled: this.settings.enabled === true,
        ready: Boolean(this.recogniser?.ready),
        // So that "why are there only forty?" can be answered by looking,
        // rather than by reading the source.
        maxUnknown: this.maxUnknown,
        people: this.store.people.map((person) => ({
          id: person.id,
          name: person.name,
          examples: person.embeddings.length,
          photos: person.photos?.filter(Boolean).length ?? 0,
          // One flag per example, in order, so the dashboard can show a tile
          // for every example rather than only for the ones with a picture —
          // and so the Remove button on tile n removes example n.
          pictures: person.embeddings.map((_, n) => Boolean(person.photos?.[n])),
          createdAt: person.createdAt,
        })),
        unknown: this.store.unknown.map((face) => ({
          id: face.id,
          cameraId: face.cameraId,
          eventId: face.eventId,
          at: face.at,
          hasScene: Boolean(face.scene),
        })),
      },
    }));

    // The crop itself, so the dashboard can show who it is asking about.
    // Named faces keep no image: once a face has a name, the numbers are
    // what matching uses, and a stored photograph of someone is a heavier
    // thing to keep than the vector derived from it.
    host.route('GET', '/face', async (req) => {
      const id = req.query.id;

      // A named person's own pictures, by position rather than by file name,
      // so the dashboard never has to know where anything is kept.
      if (req.query.personId) {
        const person = this.store.people.find((p) => p.id === req.query.personId);
        const photo = person?.photos?.[Number(req.query.n ?? 0)];
        if (!photo) return { status: 404, body: { error: 'no such picture' } };
        try {
          return { contentType: 'image/jpeg', body: await readFile(photo) };
        } catch {
          return { status: 404, body: { error: 'the picture is no longer on disk' } };
        }
      }

      const face = this.store.unknown.find((f) => f.id === id);
      if (!face) return { status: 404, body: { error: 'no such face' } };
      // Two views of the same moment: the face, and the whole person it was
      // cut out of. Naming a stranger from a head-and-shoulders thumbnail is
      // guesswork; the wider one is usually what settles it.
      const file = req.query.view === 'scene' ? face.scene : face.image;
      if (!file) return { status: 404, body: { error: 'no such view' } };
      try {
        return { contentType: 'image/jpeg', body: await readFile(file) };
      } catch {
        return { status: 404, body: { error: 'the crop is no longer on disk' } };
      }
    });

    // Name one of the waiting faces, creating the person if they are new.
    host.route('GET', '/plates', async () => ({
      body: {
        enabled: Boolean(this.settings.readPlates),
        ready: Boolean(this.plates?.ready),
        max: 500,
        plates: (this.plateNames?.all ?? []).map((p) => ({
          text: p.text,
          name: p.name,
          count: p.count,
          bestScore: p.bestScore,
          firstSeen: p.firstSeen,
          lastSeen: p.lastSeen,
        })),
      },
    }));

    host.route('POST', '/plates/name', async (req) => {
      const body = (req.body ?? {}) as { text?: string; name?: string };
      if (!body.text) return { status: 400, body: { error: 'text is required' } };
      if (!this.plateNames) return { status: 409, body: { error: 'plate reading is off' } };

      // An empty name withdraws one rather than storing a blank, which is
      // what the dashboard sends when the field is cleared.
      const wanted = body.name === undefined || body.name.trim() === ''
        ? undefined
        : tidyName(body.name);
      if (body.name && body.name.trim() !== '' && !wanted) {
        return { status: 400, body: { error: 'a name must be 1 to 64 characters' } };
      }

      const text = body.text.toUpperCase();
      if (!(await this.plateNames.setName(text, wanted))) {
        return { status: 404, body: { error: 'that plate has not been seen' } };
      }

      // The events carry their own copy, so history has to hear about it.
      host.emit('plate.named', { text, name: wanted });
      host.log.info(wanted ? `${text} is now "${wanted}"` : `${text} is no longer named`);
      return { body: { text, name: wanted } };
    });

    host.route('POST', '/plates/forget', async (req) => {
      const body = (req.body ?? {}) as { text?: string };
      if (!body.text) return { status: 400, body: { error: 'text is required' } };
      if (!this.plateNames) return { status: 409, body: { error: 'plate reading is off' } };
      const text = body.text.toUpperCase();
      if (!(await this.plateNames.forget(text))) {
        return { status: 404, body: { error: 'that plate has not been seen' } };
      }
      // Forgetting withdraws the name from the events too: an events list
      // still calling it "Our car" asserts what the Plates tab no longer does.
      host.emit('plate.named', { text, name: undefined });
      host.log.info(`forgot plate ${text}`);
      return { body: { text, forgotten: true } };
    });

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
      // The face crop is kept and shown against the person; the wider scene
      // is not, because one picture per example is enough to check a name by
      // and the scene holds whatever else was in the garden at the time.
      if (face) await this.keepPhoto(person, face);
      await this.save();

      host.log.info(`face named: ${person.name} (${person.embeddings.length} example(s))`);
      return { body: { ok: true, person: { id: person.id, name: person.name } } };
    });

    /**
     * Remove one example of a person: the picture and, crucially, the numbers
     * behind it.
     *
     * This is the repair that did not exist when a stranger was announced as
     * a householder. The gallery had taught itself five bad examples and the
     * only button on the screen was Forget, which throws away the good ones
     * too and makes you name the person again from scratch.
     *
     * Removing the last example forgets the person, because somebody with no
     * examples can never be recognised again and a row that can only sit
     * there is worse than an honest absence. The dashboard says so on the
     * button before you press it.
     */
    host.route('POST', '/forget-example', async (req) => {
      const body = (req.body ?? {}) as { personId?: string; n?: number };
      const person = this.store.people.find((p) => p.id === body.personId);
      if (!person) return { status: 404, body: { error: 'no such person' } };

      const index = Number(body.n);
      if (!Number.isInteger(index) || index < 0 || index >= person.embeddings.length) {
        return { status: 400, body: { error: 'no such example' } };
      }

      const photo = removeExample(person, index);
      if (photo) await rm(photo, { force: true }).catch(() => undefined);

      const forgotten = person.embeddings.length === 0;
      if (forgotten) {
        this.store.people = this.store.people.filter((p) => p.id !== person.id);
        // Only when the person themselves goes. Removing one bad example is
        // a correction to the gallery, not a statement that every past
        // sighting was wrong, and quietly stripping names off months of
        // events would be a far bigger thing than the button promised.
        host.emit('person.forgotten', { personId: person.id, name: person.name, at: Date.now() });
      }
      await this.save();

      host.log.info(
        forgotten
          ? `${person.name} forgotten: the last example was removed by hand`
          : `an example of ${person.name} was removed by hand, ${person.embeddings.length} left`,
      );
      return { body: { ok: true, forgotten, left: person.embeddings.length } };
    });

    // Forget a person entirely, or one waiting face.
    host.route('POST', '/forget', async (req) => {
      const body = (req.body ?? {}) as { personId?: string; faceId?: string };
      const before = this.store.people.length + this.store.unknown.length;

      if (body.personId) {
        const going = this.store.people.filter((p) => p.id === body.personId);
        this.store.people = this.store.people.filter((p) => p.id !== body.personId);
        // Forgetting has always meant the embeddings go. Now that pictures
        // are kept too, it has to mean those as well, or "Forget" would
        // leave the photographs of somebody behind on the disk.
        for (const person of going) {
          for (const file of person.photos ?? []) {
            if (file) await rm(file, { force: true }).catch(() => undefined);
          }
          // And off the events, where the name is still on the screen.
          host.emit('person.forgotten', { personId: person.id, name: person.name, at: Date.now() });
        }
      }
      if (body.faceId) {
        const going = this.store.unknown.filter((f) => f.id === body.faceId);
        this.store.unknown = this.store.unknown.filter((f) => f.id !== body.faceId);
        for (const face of going) await this.discard(face);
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
      // Pictures used to be a separate list of the four most recent. Bring
      // whatever is on disk into step with the examples, so an index means
      // one thing everywhere from here on.
      for (const person of this.store.people) alignPhotos(person);
      this.storeIsAuthoritative = true;
    } catch (err) {
      this.store = { people: [], unknown: [] };
      // "There is no file yet" and "the file would not read" produce the
      // same empty gallery and mean opposite things. Only the first is
      // evidence that nobody is known — and the difference matters, because
      // that evidence is about to take names off the user's events.
      this.storeIsAuthoritative = (err as NodeJS.ErrnoException)?.code === 'ENOENT';
      if (!this.storeIsAuthoritative) {
        this.host?.log.warn(
          `could not read the people file, so no name will be touched: ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * Tell the rest of Magpie who is currently known.
   *
   * The events table records a name, not an id, and nothing was ever told
   * when a person stopped existing — so a name removed from the People tab
   * stayed on the Events tab indefinitely, which is where it is most visible
   * and least true.
   *
   * Silent when the gallery could not be read: an empty list means "nobody is
   * known", and a disk hiccup must not be allowed to say that.
   */
  private announceKnownPeople(): void {
    if (!this.host || !this.storeIsAuthoritative) return;
    this.host.emit('people.known', {
      names: this.store.people.map((person) => person.name),
      at: Date.now(),
    });
  }

  /** Whether the gallery on disk was actually read, as opposed to assumed
   *  empty after a failure. Only a real read may clear names from events. */
  private storeIsAuthoritative = false;

  private async save(): Promise<void> {
    await mkdir(this.storageDir, { recursive: true });
    await writeFile(this.storePath, JSON.stringify(this.store, null, 2), 'utf8');
  }
}

/**
 * How far a frame sits from the moment wanted, signed and in seconds.
 *
 * Negative is before the event, which is the ordinary case and the useful
 * one. Spelled out rather than left as two timestamps to subtract in your
 * head at the point where a mistake is least visible.
 */
function offsetFrom(wantedAt: number, frameAt: number): string {
  const seconds = (frameAt - wantedAt) / 1000;
  return `${seconds >= 0 ? '+' : ''}${seconds.toFixed(1)}s from the event`;
}

/** A box as whole percentages, which is all the log needs it to be. */
function describeBox(box: Box): string {
  const pc = (n: number): number => Math.round(n * 100);
  return `${pc(box.width)}x${pc(box.height)}% at ${pc(box.x)},${pc(box.y)}%`;
}

/** Which stream was picked, in the terms the picking was done on. */
function describeStream(stream: StreamSpec): string {
  const tags = [stream.record ? 'record' : undefined, stream.detect ? 'detect' : undefined]
    .filter(Boolean)
    .join('+');
  // The path only. The host is the camera's address and the userinfo is its
  // password, and neither belongs in a log; the path is the part that says
  // main stream or substream.
  let where = 'unparseable url';
  try {
    where = new URL(stream.url).pathname;
  } catch {
    // Left as it is: a URL this cannot parse is one worth not printing.
  }
  const declared =
    stream.width && stream.height ? `${stream.width}x${stream.height}` : 'size undeclared';
  return `${stream.name} ${where} ${declared} [${tags || 'no flags'}]`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * How long one decode may take before it is given up on.
 *
 * Snapshots live on the same share as the footage, so a decode can block on
 * storage rather than on work. Without a limit the promise never settles, the
 * ffmpeg child stays, and everything it has already written to the pipe is
 * held for as long as the process runs — which is a leak wearing the costume
 * of a slow disk.
 */
const DECODE_TIMEOUT_MS = 20_000;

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
    const timer = setTimeout(() => child.kill('SIGKILL'), DECODE_TIMEOUT_MS);
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => errors.push(c));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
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

/**
 * Pixels to show a face at, at most.
 *
 * It used to be 160, and the dashboard then displayed that at 64 — so a face
 * cut out of a 5120-wide recording was shown at a fortieth of the detail that
 * had been captured of it, and nobody could tell who they were looking at.
 */
const FACE_VIEW_PX = 384;

/** And the whole person, which is the picture that usually answers the
 *  question. The person crop arrives 640 across, so this keeps it as it is. */
const SCENE_VIEW_PX = 640;

/**
 * How much room to leave around the face box.
 *
 * Generous, because the margin is what carries hair, ears, a hat, a collar —
 * the things a person actually recognises somebody by. The detector's box is
 * drawn tight around eyes, nose and mouth, and a crop that tight looks like
 * nobody in particular.
 */
const FACE_MARGIN = 0.6;

/** Write the face as a JPEG, for the dashboard to show while naming it. */
function writeFaceCrop(
  ffmpegPath: string,
  image: RgbImage,
  face: { x: number; y: number; width: number; height: number },
  file: string,
): Promise<void> {
  const { left, top, width, height } = faceViewBox(face, image, FACE_MARGIN);

  return writeJpeg(ffmpegPath, image, file, [
    `crop=${width}:${height}:${left}:${top}`,
    // Shrink to fit, never stretch to fill. Enlarging a small face to a fixed
    // size makes a blurred smear look like detail, which is the same mistake
    // that once put a patch of hedge in the queue to be named.
    `scale='min(${FACE_VIEW_PX},iw)':-2`,
  ]);
}

/** Write the whole person the face was found in. */
function writeScene(ffmpegPath: string, image: RgbImage, file: string): Promise<void> {
  return writeJpeg(ffmpegPath, image, file, [`scale='min(${SCENE_VIEW_PX},iw)':-2`]);
}

/** Encode a raw RGB frame to a JPEG on disk, through a filter chain. */
function writeJpeg(
  ffmpegPath: string,
  image: RgbImage,
  file: string,
  filters: string[],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24',
      '-s', `${image.width}x${image.height}`,
      '-i', 'pipe:0',
      '-vf', filters.join(','),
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
