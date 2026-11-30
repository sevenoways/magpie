import type { BoundingBox, Polygon } from './geometry.js';

/** Every capability a device can advertise.
 *
 *  Borrowed from Scrypted's best idea: the core knows nothing about camera
 *  brands or detector vendors. A plugin says "this device is a VideoCamera and
 *  a MotionSensor", and the core and UI light up the matching features. Adding
 *  a camera vendor never means touching the core. */
export enum DeviceInterface {
  VideoCamera = 'VideoCamera',
  Snapshot = 'Snapshot',
  MotionSensor = 'MotionSensor',
  ObjectDetector = 'ObjectDetector',
  PanTiltZoom = 'PanTiltZoom',
  Intercom = 'Intercom',
  Battery = 'Battery',
  Light = 'Light',
  Siren = 'Siren',
  Bridge = 'Bridge',
}

export interface DeviceDescriptor {
  /** Stable id, unique within the plugin that provides it. */
  id: string;
  name: string;
  /** Plugin id that owns this device. Set by the core, not the plugin. */
  pluginId?: string;
  interfaces: DeviceInterface[];
  manufacturer?: string;
  model?: string;
  firmware?: string;
}

/** How to pull pixels from a camera.
 *
 *  Cameras usually publish several streams. We care about the distinction
 *  Frigate leans on: a cheap low-resolution substream is plenty for motion and
 *  detection, while the main stream is what you actually want on disk. Running
 *  detection against the main stream wastes an enormous amount of CPU for no
 *  accuracy gain. */
export interface StreamSpec {
  /** Human label, e.g. "main" or "sub". */
  name: string;
  url: string;
  /** Prefer this stream for recording to disk. */
  record?: boolean;
  /** Prefer this stream for motion detection and inference. */
  detect?: boolean;
  width?: number;
  height?: number;
  /** Set when the camera speaks something other than h264. */
  videoCodec?: 'h264' | 'h265' | 'mjpeg';
  audioCodec?: 'aac' | 'pcm_alaw' | 'pcm_mulaw' | 'opus' | 'none';
  /** RTSP transport. TCP is slower to start but survives packet loss far
   *  better; most consumer cameras are happier on TCP. */
  transport?: 'tcp' | 'udp';
}

export interface VideoCamera {
  getStreams(): Promise<StreamSpec[]>;
}

export interface Snapshot {
  /** A current still frame as JPEG bytes. */
  takeSnapshot(): Promise<Buffer>;
}

export interface ObjectDetectionResult {
  label: string;
  /** 0..1 */
  score: number;
  box: BoundingBox;
}

export interface ObjectDetectorInput {
  /** Raw RGB24 pixel data, width*height*3 bytes. */
  rgb: Buffer;
  width: number;
  height: number;
  /** Only look for these labels. Empty or absent means "everything the model knows". */
  labels?: string[];
}

export interface ObjectDetector {
  /** Labels this detector can emit, so the UI and config can validate. */
  getSupportedLabels(): Promise<string[]>;
  detect(input: ObjectDetectorInput): Promise<ObjectDetectionResult[]>;
}

/** A bridge republishes Magpie's devices to some external ecosystem:
 *  Home Assistant over MQTT, HomeKit over HAP, and so on. */
export interface Bridge {
  /** Called once at startup and again whenever the device list changes. */
  syncDevices(devices: DeviceDescriptor[]): Promise<void>;
}

export interface Zone {
  name: string;
  polygon: Polygon;
  /** Only these labels trigger an event in this zone. Empty means any. */
  labels?: string[];
  /** A detection must cover at least this fraction of the frame to count.
   *  Filters out the false positives that come from distant noise. */
  minArea?: number;
}
