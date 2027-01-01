import type { Zone } from './interfaces.js';

export interface MotionConfig {
  /** Per-pixel luma delta that counts as changed. Higher tolerates noise and
   *  sensor grain; lower catches subtler movement. */
  threshold: number;
  /** Fraction of the frame that must change before we call it motion. This is
   *  the knob that stops a swaying tree waking the GPU up all night. */
  minMagnitude: number;
  /** Frames per second to sample for motion. Motion detection is cheap, but
   *  there is no point running it faster than objects move. */
  fps: number;
  /** Areas to ignore completely: a public pavement, a neighbour's window, a
   *  timestamp overlay that changes every second. */
  masks: Zone[];
}

export interface DetectConfig {
  enabled: boolean;
  /** Only run inference while motion is active. This is the single biggest
   *  performance decision in the whole system. */
  motionGated: boolean;
  /** Cap inference rate even during sustained motion. */
  maxFps: number;
  /** Minimum score to report. */
  minScore: number;
  /** Labels we care about. Everything else the model finds is discarded. */
  labels: string[];
}

export interface EventsConfig {
  /** Keep an event, and the still saved with it, for this many days.
   *
   *  Magpie keeps no footage: the NVR it watches is the recorder. What it
   *  keeps is the record of what it saw and who it recognised, which is
   *  small enough that a generous window costs nothing. */
  retainDays: number;
}

export interface CameraConfig {
  id: string;
  name: string;
  enabled?: boolean;
  /** Plugin that provides this camera. Defaults to the generic RTSP plugin. */
  provider?: string;
  /** Provider-specific settings: urls, credentials, host, and so on. */
  options?: Record<string, unknown>;
  motion?: Partial<MotionConfig>;
  detect?: Partial<DetectConfig>;
  /** Per-camera recording, merged over the global record config. */
  record?: Partial<RecordConfig>;
  zones?: Zone[];
}

export interface UpdateConfig {
  /** Checking contacts a server, so it is opt-out and never automatic. */
  enabled: boolean;
  /** Where the published version is read from. Points at this project's own
   *  add-on manifest; change it if you host your own build. */
  manifestUrl: string;
}

export interface RecordConfig {
  enabled: boolean;
  /** Keep every second of footage for this many days, events or not. */
  retainDays: number;
  /** Keep footage that overlaps a detection event for this many days. The
   *  second clock: cheap long-term retention of the moments that mattered,
   *  short retention of everything else. */
  retainEventDays: number;
  /** Length of each segment on disk, seconds. */
  segmentSeconds: number;
  /** Seconds of footage before and after an event to include in its clip. */
  preCapture: number;
  postCapture: number;
  /**
   * Stop recording while the disk has less than this much room, in GB.
   *
   * The reason recording was removed in 2.0, and the reason it is safe to
   * have back. The old recorder retained by age alone, so two channels at
   * about 4 GB an hour filled a 500 GB share in under a week, and then
   * every write failed with ENOSPC — including the snapshots and the face
   * crops, which have nothing to do with recording. Footage is the least
   * important thing Magpie writes, so it is the thing that yields.
   *
   * Age retention still applies. This is the floor underneath it, for when
   * the footage arrives faster than the days tick by.
   */
  minFreeGb: number;
  /**
   * Where footage goes, when it should not go in dataDir.
   *
   * Recording is the one thing here that is measured in hundreds of
   * gigabytes, and the box Magpie runs on rarely has them. A NAS does.
   */
  dir?: string;
}

export interface MagpieConfig {
  /** HTTP + WebSocket API port. */
  port: number;
  /** Where snapshots and the event database live. */
  dataDir: string;
  /** Absolute path to ffmpeg, or just "ffmpeg" to use PATH. */
  ffmpegPath: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** Update checking. Nothing is contacted unless you press the button. */
  updates: UpdateConfig;
  /** Where the event database lives, when it should not live in dataDir.
   *
   *  Stills belong wherever there is room for them, and that is routinely a
   *  NAS. SQLite does not belong there: its locking is unreliable over SMB and
   *  NFS, and a database that is corrupted by a network hiccup takes every
   *  event with it. So the two can be separated. */
  databaseDir?: string;
  record: RecordConfig;
  motion: MotionConfig;
  detect: DetectConfig;
  events: EventsConfig;
  cameras: CameraConfig[];
  /** Keyed by plugin id. A plugin absent from here is still loaded but
   *  receives an empty settings object. */
  plugins: Record<string, { enabled?: boolean } & Record<string, unknown>>;
}

export const DEFAULT_CONFIG: MagpieConfig = {
  port: 8080,
  dataDir: './data',
  ffmpegPath: 'ffmpeg',
  logLevel: 'info',
  record: {
    enabled: false,
    retainDays: 7,
    retainEventDays: 30,
    segmentSeconds: 60,
    preCapture: 10,
    postCapture: 10,
    minFreeGb: 25,
  },
  updates: {
    enabled: true,
    manifestUrl: 'https://raw.githubusercontent.com/sevenoways/magpie/main/addon/config.yaml',
  },
  motion: { threshold: 22, minMagnitude: 0.0035, fps: 5, masks: [] },
  detect: {
    enabled: false,
    motionGated: true,
    maxFps: 5,
    minScore: 0.45,
    labels: ['person', 'car', 'truck', 'bus', 'bicycle', 'motorcycle', 'cat', 'dog'],
  },
  events: { retainDays: 30 },
  cameras: [],
  plugins: {},
};
