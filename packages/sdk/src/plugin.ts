import type { DeviceDescriptor } from './interfaces.js';
import type { MagpieEvents, MagpieEventName } from './events.js';
import type { MagpieConfig } from './config.js';

export interface Logger {
  debug(message: string, ...rest: unknown[]): void;
  info(message: string, ...rest: unknown[]): void;
  warn(message: string, ...rest: unknown[]): void;
  error(message: string, ...rest: unknown[]): void;
}

/** What the core hands a plugin at load time.
 *
 *  Deliberately small. A plugin can read config, emit and observe events,
 *  register devices and ask for the ffmpeg path. It cannot reach into the
 *  core's internals, which is what keeps plugins hot-reloadable. */
export interface PluginHost {
  readonly pluginId: string;
  readonly log: Logger;
  readonly config: Readonly<MagpieConfig>;
  /** This plugin's slice of config.plugins, already defaulted to {}. */
  readonly settings: Record<string, unknown>;
  /** Directory this plugin may write to. Created before onLoad is called. */
  readonly storageDir: string;
  /** Where Magpie itself is installed, for finding files that ship with it
   *  rather than files it writes — a detection model, say. Separate from
   *  storageDir on purpose: dataDir is routinely moved to a bigger disk, and
   *  anything that derived the install root from it would then look in the
   *  wrong place. */
  readonly rootDir: string;

  emit<K extends MagpieEventName>(event: K, payload: MagpieEvents[K]): void;
  on<K extends MagpieEventName>(event: K, handler: (payload: MagpieEvents[K]) => void): () => void;

  /** Publish devices this plugin provides. Safe to call repeatedly; the core
   *  diffs against what the plugin registered previously. */
  registerDevices(devices: DeviceDescriptor[]): void;

  /** Look up a live device object provided by any plugin, cast to the
   *  interface you need. Returns undefined if no plugin provides it. */
  getDevice<T = unknown>(deviceId: string): T | undefined;

  /** Register an HTTP route under /api/plugins/<pluginId>/. Lets a plugin
   *  expose its own endpoints without the core knowing about them. */
  route(
    method: 'GET' | 'POST',
    path: string,
    handler: (req: PluginRequest) => Promise<PluginResponse>,
  ): void;
}

export interface PluginRequest {
  path: string;
  query: Record<string, string>;
  body?: unknown;
}

export interface PluginResponse {
  status?: number;
  contentType?: string;
  body: unknown;
}

/** A plugin's default export.
 *
 *  onLoad should return quickly: start work in the background rather than
 *  blocking, or one slow camera delays the whole server coming up. */
export interface MagpiePlugin {
  readonly id: string;
  readonly name: string;
  onLoad(host: PluginHost): Promise<void>;
  onUnload?(): Promise<void>;
  /** Return a live object implementing the interfaces this device advertises. */
  getDevice?(deviceId: string): unknown | undefined;
}

export type PluginFactory = () => MagpiePlugin;
