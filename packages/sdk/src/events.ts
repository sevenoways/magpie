import type { BoundingBox } from './geometry.js';
import type { ObjectDetectionResult } from './interfaces.js';

/** Lifecycle of a detection event.
 *
 *  Frigate's review model, which is the right one: raw motion is noise, and
 *  nobody wants a notification for every leaf. An event only becomes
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
  /** Whether a clip has been written for this event. */
  hasClip: boolean;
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

/** Everything the core can emit. Plugins and the web UI both subscribe to this
 *  single typed bus, so there is exactly one place to look when wiring a new
 *  integration. */
export interface MagpieEvents {
  'camera.state': CameraStateEvent;
  'camera.motion': MotionEvent;
  'detection.raw': { cameraId: string; results: ObjectDetectionResult[]; at: number };
  'event.new': DetectionEvent;
  'event.update': DetectionEvent;
  'event.end': DetectionEvent;
  'recording.segment': { cameraId: string; path: string; startedAt: number; duration: number };
  'devices.changed': { count: number };
  'log': { level: 'debug' | 'info' | 'warn' | 'error'; scope: string; message: string; at: number };
}

export type MagpieEventName = keyof MagpieEvents;
