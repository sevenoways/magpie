import type { BoundingBox } from './geometry.js';
import type { ObjectDetectionResult } from './interfaces.js';

/** Lifecycle of a detection event.
 *
 *  A review model rather than a motion log: raw motion is noise, and nobody
 *  wants a notification for every leaf. An event only becomes
 *  interesting once an object was recognised in a zone you care about, and it
 *  stays open while that object is still around. */
export type EventState = 'new' | 'update' | 'end';

export interface DetectionEvent {
  id: string;
  cameraId: string;
  state: EventState;
  /** Epoch ms. */
  startedAt: number;
  endedAt?: number;
  /** Highest-scoring label seen across the event's lifetime. */
  label: string;
  /** Best score seen so far. */
  topScore: number;
  /** Most recent box, for drawing an overlay. */
  box?: BoundingBox;
  /** Zones this object has entered at any point during the event. */
  zones: string[];
  hasSnapshot: boolean;
}

export interface MotionEvent {
  cameraId: string;
  motion: boolean;
  /** Fraction of the detect frame that changed, 0..1. */
  magnitude: number;
  /** Regions that changed, in normalised coordinates. */
  regions: BoundingBox[];
  at: number;
}

export interface CameraStateEvent {
  cameraId: string;
  status: 'online' | 'offline' | 'starting' | 'error';
  message?: string;
  at: number;
}

/** The picture an event should be remembered by.
 *
 *  Not the frame that happens to be live when the event arrives. The
 *  camera's own AI reports a person several seconds after it saw one, so a
 *  still grabbed on arrival is reliably a picture of an empty driveway —
 *  shipped in 2.3.0, and a walk proved it within the hour. The face pass
 *  has already chosen the right frame out of the ones it holds; this is how
 *  that frame reaches the rest of Magpie instead of being cropped to a face
 *  and thrown away. */
export interface EventSnapshot {
  eventId: string;
  cameraId: string;
  /** The whole frame, as JPEG. */
  jpeg: Buffer;
  /** When the frame was taken — usually before the event it belongs to. */
  at: number;
}

/** A face Magpie found on a detection event, named or not.
 *
 *  Recognition used to end at a log line. The name existed for the width of
 *  one line of text and was then gone: the event store never learned it, the
 *  bus never carried it, and so Home Assistant could say somebody was at the
 *  door but never who — which is the half of the question worth answering.
 *  This is how a recognition leaves the plugin. */
export interface FaceSighting {
  cameraId: string;
  /** The detection event the face was cut from. */
  eventId: string;
  /** Set only when the match cleared the threshold. */
  personId?: string;
  name?: string;
  /** How close the match was, 0..1. Absent when nobody matched.
   *
   *  Carried deliberately: a name at 0.47 and a name at 0.95 are not the same
   *  claim, and a notification that hides the difference invites the reader to
   *  trust both equally. */
  similarity?: number;
  at: number;
}

/** Everything the core can emit. Plugins and the web UI both subscribe to this
 *  single typed bus, so there is exactly one place to look when wiring a new
 *  integration. */
export interface CameraRenamedEvent {
  cameraId: string;
  name: string;
}

export interface PlateReadEvent {
  cameraId: string;
  eventId: string;
  /** What this plate is called, where the gallery knows it. */
  name?: string;
  /** The characters, uppercased, with punctuation removed. */
  text: string;
  /** The least confident character in it, 0..1. */
  confidence: number;
  at: number;
}

export interface PlateNamedEvent {
  /** The characters, as stored. */
  text: string;
  /** What it is now called, or undefined where the name was withdrawn. */
  name?: string;
}

export interface MagpieEvents {
  'camera.state': CameraStateEvent;
  /** A camera's display name changed. The id never does. */
  'camera.renamed': CameraRenamedEvent;
  /** A licence plate was read off a vehicle. */
  'plate.read': PlateReadEvent;
  /** A plate was given a name, or had one taken away. */
  'plate.named': PlateNamedEvent;
  'camera.motion': MotionEvent;
  'detection.raw': { cameraId: string; results: ObjectDetectionResult[]; at: number };
  'event.new': DetectionEvent;
  'event.update': DetectionEvent;
  'event.end': DetectionEvent;
  /** A better picture for an event, from a plugin that had one. */
  'event.snapshot': EventSnapshot;
  'face.recognised': FaceSighting;
  /** A face that matched nobody. The stranger at the door is usually the
   *  notification that matters, so it is a first-class event, not an absence. */
  'face.unknown': FaceSighting;
  /**
   * A person was forgotten, so nothing should go on claiming to be them.
   *
   * Carries the name as well as the id because the events table records only
   * the name — it is what was shown on the screen, and the id of somebody
   * deleted means nothing to a row written months ago.
   */
  'person.forgotten': { personId: string; name: string; at: number };
  /**
   * Everyone Magpie currently knows, so stale names can be cleaned up.
   *
   * Sent when the gallery is read and whenever it changes. The gallery is the
   * authority on who exists; an event naming somebody who is no longer in it
   * is a claim nothing stands behind any more. This exists because a person
   * forgotten before `person.forgotten` did — or by a hand edit of the file —
   * would otherwise keep their name on the Events tab for ever.
   */
  'people.known': { names: string[]; at: number };
  'devices.changed': { count: number };
  'log': { level: 'debug' | 'info' | 'warn' | 'error'; scope: string; message: string; at: number };
}

export type MagpieEventName = keyof MagpieEvents;
