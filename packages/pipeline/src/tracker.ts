import { randomUUID } from 'node:crypto';
import type { BoundingBox, DetectionEvent, ObjectDetectionResult, Zone } from '@magpie/sdk';
import { boxArea, boxInZone, centreDistance, iou } from '@magpie/sdk';

/** Minimum overlap for a detection to be considered the same object as an
 *  existing track. Low enough to survive a fast-moving person between frames,
 *  high enough not to merge two people standing side by side. */
const MATCH_IOU = 0.25;

/** How long a track survives without a matching detection before the event
 *  closes. Detectors miss frames constantly — a person turning sideways, a car
 *  briefly behind a pillar — and closing instantly would shred one real event
 *  into a dozen fragments. */
const TRACK_TIMEOUT_MS = 4_000;

/** How many box-spans apart two detections may be and still be considered the
 *  same object when they do not overlap at all. Roughly "it cannot have moved
 *  more than one and a half times its own size since we last looked". */
const PROXIMITY_SPANS = 1.5;

/** How much a box may grow or shrink between frames and still match on
 *  proximity. A person walking towards a camera grows steadily; a wholly
 *  different object usually does not match in size at all. */
const SIZE_RATIO_TOLERANCE = 2.5;

interface Track {
  id: string;
  label: string;
  topScore: number;
  box: BoundingBox;
  startedAt: number;
  lastSeenAt: number;
  zones: Set<string>;
  /** Consecutive frames this track has been matched. A track is not promoted
   *  to a real event until it has been seen a few times, which is what
   *  suppresses the single-frame false positive. */
  hits: number;
  /** Whether we have already emitted event.new for this track. */
  announced: boolean;
}

export interface TrackerOutput {
  /** Events to emit, already in the right state. */
  events: Array<{ event: DetectionEvent; kind: 'new' | 'update' | 'end' }>;
}

export interface TrackerOptions {
  cameraId: string;
  zones: Zone[];
  /** Frames a track must appear in before it becomes an event. */
  minHits?: number;
  /** Detections smaller than this fraction of the frame are discarded as
   *  noise. Distant false positives are the most common kind. */
  minArea?: number;
}

/**
 * Turns a stream of per-frame detections into discrete, reviewable events.
 *
 * This is the piece that makes a system pleasant rather than infuriating.
 * Nobody wants a notification per frame, or per leaf. You want to be told "a person was in the driveway, here
 * is the clip" exactly once, and you want the system to confirm the object was
 * really there before it tells you anything at all.
 */
export class ObjectTracker {
  private tracks: Track[] = [];

  /** How many tracks are alive, for the memory line. */
  get size(): number {
    return this.tracks.length;
  }
  private readonly minHits: number;
  private readonly minArea: number;
  private zones: Zone[];

  constructor(private readonly opts: TrackerOptions) {
    this.minHits = opts.minHits ?? 2;
    this.minArea = opts.minArea ?? 0.0008;
    this.zones = opts.zones;
  }

  updateZones(zones: Zone[]): void {
    this.zones = zones;
  }

  /** Feed one frame's detections. Call with an empty array on frames where no
   *  inference ran, so tracks can still time out. */
  update(results: ObjectDetectionResult[], now = Date.now()): TrackerOutput {
    const out: TrackerOutput = { events: [] };
    const usable = results.filter((r) => boxArea(r.box) >= this.minArea);
    const claimed = new Set<Track>();

    for (const result of usable) {
      const match = this.bestMatch(result, claimed);
      if (match) {
        claimed.add(match);
        match.box = result.box;
        match.lastSeenAt = now;
        match.hits += 1;
        if (result.score > match.topScore) {
          match.topScore = result.score;
          // Keep the label from the most confident sighting. A car briefly
          // guessed as a truck should not rename the whole event.
          match.label = result.label;
        }
        this.recordZones(match);

        if (!match.announced && match.hits >= this.minHits) {
          match.announced = true;
          out.events.push({ event: this.toEvent(match, 'new'), kind: 'new' });
        } else if (match.announced) {
          out.events.push({ event: this.toEvent(match, 'update'), kind: 'update' });
        }
      } else {
        const track: Track = {
          id: randomUUID(),
          label: result.label,
          topScore: result.score,
          box: result.box,
          startedAt: now,
          lastSeenAt: now,
          zones: new Set(),
          hits: 1,
          announced: false,
        };
        this.recordZones(track);
        this.tracks.push(track);
        // A brand new track with minHits of 1 is an event immediately.
        if (track.hits >= this.minHits) {
          track.announced = true;
          out.events.push({ event: this.toEvent(track, 'new'), kind: 'new' });
        }
      }
    }

    // Expire stale tracks.
    const survivors: Track[] = [];
    for (const track of this.tracks) {
      if (now - track.lastSeenAt <= TRACK_TIMEOUT_MS) {
        survivors.push(track);
        continue;
      }
      // Only announce an ending for something we announced a beginning for.
      if (track.announced) {
        const event = this.toEvent(track, 'end');
        event.endedAt = track.lastSeenAt;
        out.events.push({ event, kind: 'end' });
      }
    }
    this.tracks = survivors;
    return out;
  }

  /** Close every open track, e.g. on shutdown or when a camera goes offline,
   *  so no event is left hanging open in the database forever. */
  flush(now = Date.now()): TrackerOutput {
    const out: TrackerOutput = { events: [] };
    for (const track of this.tracks) {
      if (!track.announced) continue;
      const event = this.toEvent(track, 'end');
      event.endedAt = now;
      out.events.push({ event, kind: 'end' });
    }
    this.tracks = [];
    return out;
  }

  get openEventIds(): string[] {
    return this.tracks.filter((t) => t.announced).map((t) => t.id);
  }

  private bestMatch(result: ObjectDetectionResult, claimed: Set<Track>): Track | undefined {
    let best: Track | undefined;
    let bestScore = MATCH_IOU;

    for (const track of this.tracks) {
      if (claimed.has(track)) continue;
      // Require the same label: a person and a car overlapping in frame are
      // two objects, not one that changed species.
      if (track.label !== result.label) continue;
      const overlap = iou(track.box, result.box);
      if (overlap > bestScore) {
        bestScore = overlap;
        best = track;
      }
    }
    if (best) return best;

    // Overlap alone is not enough for anything moving quickly. An object that
    // travels more than about half its own width between inference frames has
    // no overlap at all with where it was, and at a detection rate of a few
    // frames per second a person at a brisk walk does exactly that. Without
    // this fallback one person crossing a driveway becomes three or four
    // separate events, which is precisely what the tracker exists to prevent.
    //
    // So: fall back to proximity, but only for a candidate of similar size,
    // which is what stops two different people in the same area being merged.
    let bestDistance = Infinity;
    for (const track of this.tracks) {
      if (claimed.has(track)) continue;
      if (track.label !== result.label) continue;

      const span = Math.max(track.box.width, track.box.height, 0.01);
      const distance = centreDistance(track.box, result.box);
      if (distance > span * PROXIMITY_SPANS) continue;

      const sizeRatio =
        boxArea(track.box) > 0 ? boxArea(result.box) / boxArea(track.box) : Infinity;
      if (sizeRatio < 1 / SIZE_RATIO_TOLERANCE || sizeRatio > SIZE_RATIO_TOLERANCE) continue;

      if (distance < bestDistance) {
        bestDistance = distance;
        best = track;
      }
    }
    return best;
  }

  /** Zones are cumulative over an event's lifetime, not just the current
   *  frame: "this person crossed the driveway and then the porch" is the
   *  useful statement, and it is what makes zone-based automations reliable. */
  private recordZones(track: Track): void {
    for (const zone of this.zones) {
      if (zone.labels?.length && !zone.labels.includes(track.label)) continue;
      if (zone.minArea && boxArea(track.box) < zone.minArea) continue;
      if (boxInZone(track.box, zone.polygon)) track.zones.add(zone.name);
    }
  }

  private toEvent(track: Track, state: 'new' | 'update' | 'end'): DetectionEvent {
    return {
      id: track.id,
      cameraId: this.opts.cameraId,
      state,
      startedAt: track.startedAt,
      label: track.label,
      topScore: track.topScore,
      box: track.box,
      zones: [...track.zones],
      hasClip: false,
      hasSnapshot: false,
    };
  }
}
