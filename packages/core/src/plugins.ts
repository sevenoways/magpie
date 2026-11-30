import { readdir, readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  DeviceDescriptor,
  Logger,
  PluginHost,
  PluginRequest,
  PluginResponse,
  MagpieConfig,
  MagpieEventName,
  MagpieEvents,
  MagpiePlugin,
} from '@magpie/sdk';
import type { EventBus } from './bus.js';
import type { ConsoleLogger } from './logger.js';

export interface PluginRoute {
  pluginId: string;
  method: 'GET' | 'POST';
  path: string;
  handler: (req: PluginRequest) => Promise<PluginResponse>;
}

interface LoadedPlugin {
  plugin: MagpiePlugin;
  devices: DeviceDescriptor[];
  /** Unsubscribes to run on unload, so a reloaded plugin does not leave
   *  duplicate handlers behind on the bus. */
  disposers: Array<() => void>;
  dir: string;
}

/**
 * Loads plugins from disk and gives each one a narrow view of the core.
 *
 * Scrypted's architecture, and the single best idea in either project: the
 * core provides hosting and a bus, nothing more. It has no notion of camera
 * brands, detector vendors or smart-home ecosystems. A plugin declares what it
 * provides and the rest of the system adapts, which is why adding HomeKit
 * support here required no change to the camera pipeline at all.
 */
export class PluginManager {
  private loaded = new Map<string, LoadedPlugin>();
  private routes: PluginRoute[] = [];

  constructor(
    private readonly opts: {
      pluginsDir: string;
      dataDir: string;
      /** Magpie's install directory, handed to plugins as host.rootDir. */
      rootDir: string;
      config: MagpieConfig;
      bus: EventBus;
      logger: ConsoleLogger;
    },
  ) {}

  /**
   * Discover plugin packages.
   *
   * A directory qualifies if its package.json has a `magpie.plugin` entry
   * pointing at the built module. Discovery by convention rather than a
   * hard-coded list is what makes a third-party plugin a drop-in.
   */
  async discover(): Promise<Array<{ id: string; dir: string; entry: string }>> {
    const found: Array<{ id: string; dir: string; entry: string }> = [];
    let entries: string[];
    try {
      entries = await readdir(this.opts.pluginsDir);
    } catch {
      this.opts.logger.warn(`no plugins directory at ${this.opts.pluginsDir}`);
      return found;
    }

    for (const name of entries) {
      const dir = path.join(this.opts.pluginsDir, name);
      const manifestPath = path.join(dir, 'package.json');
      let manifest: { name?: string; magpie?: { plugin?: string } };
      try {
        manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      } catch {
        continue;
      }
      const relative = manifest.magpie?.plugin;
      if (!relative) continue;
      found.push({
        id: manifest.name ?? name,
        dir,
        entry: path.resolve(dir, relative),
      });
    }
    return found;
  }

  async loadAll(): Promise<void> {
    for (const candidate of await this.discover()) {
      await this.load(candidate);
    }
  }

  private async load(candidate: { id: string; dir: string; entry: string }): Promise<void> {
    const { logger, config } = this.opts;

    let module: { default?: unknown };
    try {
      // Cache-busting query so a rebuilt plugin can be reloaded in-process
      // without restarting the server.
      const url = `${pathToFileURL(candidate.entry).href}?t=${Date.now()}`;
      module = (await import(url)) as { default?: unknown };
    } catch (err) {
      logger.error(
        `plugin ${candidate.id} failed to import (${candidate.entry}): ${(err as Error).message}`,
      );
      return;
    }

    const factory = module.default;
    if (typeof factory !== 'function') {
      logger.error(`plugin ${candidate.id} has no default-exported factory function`);
      return;
    }

    let plugin: MagpiePlugin;
    try {
      plugin = (factory as () => MagpiePlugin)();
    } catch (err) {
      logger.error(`plugin ${candidate.id} factory threw: ${(err as Error).message}`);
      return;
    }

    const settings = (config.plugins[plugin.id] ?? {}) as Record<string, unknown>;
    if (settings.enabled === false) {
      logger.info(`plugin ${plugin.id} disabled in config; skipping`);
      return;
    }

    const storageDir = path.join(this.opts.dataDir, 'plugins', plugin.id);
    await mkdir(storageDir, { recursive: true });

    const record: LoadedPlugin = { plugin, devices: [], disposers: [], dir: candidate.dir };
    const host = this.makeHost(plugin.id, settings, storageDir, record);

    try {
      await plugin.onLoad(host);
      this.loaded.set(plugin.id, record);
      logger.info(`loaded plugin ${plugin.id} (${plugin.name})`);
    } catch (err) {
      logger.error(`plugin ${plugin.id} onLoad failed: ${(err as Error).message}`);
      for (const dispose of record.disposers) dispose();
    }
  }

  private makeHost(
    pluginId: string,
    settings: Record<string, unknown>,
    storageDir: string,
    record: LoadedPlugin,
  ): PluginHost {
    const { bus, logger, config } = this.opts;
    const log: Logger = logger.child(pluginId);

    return {
      pluginId,
      log,
      config,
      settings,
      storageDir,
      rootDir: this.opts.rootDir,
      emit: <K extends MagpieEventName>(event: K, payload: MagpieEvents[K]) => bus.emit(event, payload),
      on: <K extends MagpieEventName>(event: K, handler: (payload: MagpieEvents[K]) => void) => {
        const dispose = bus.on(event, handler);
        record.disposers.push(dispose);
        return dispose;
      },
      registerDevices: (devices: DeviceDescriptor[]) => {
        record.devices = devices.map((d) => ({ ...d, pluginId }));
        bus.emit('devices.changed', { count: this.allDevices().length });
      },
      getDevice: <T,>(deviceId: string): T | undefined => this.getDevice<T>(deviceId),
      route: (method, routePath, handler) => {
        const normalised = routePath.startsWith('/') ? routePath : `/${routePath}`;
        this.routes.push({ pluginId, method, path: normalised, handler });
      },
    };
  }

  /** Every device from every loaded plugin. */
  allDevices(): DeviceDescriptor[] {
    return [...this.loaded.values()].flatMap((entry) => entry.devices);
  }

  /** Ask each plugin in turn for a live device object. */
  getDevice<T = unknown>(deviceId: string): T | undefined {
    for (const entry of this.loaded.values()) {
      const device = entry.plugin.getDevice?.(deviceId);
      if (device) return device as T;
    }
    return undefined;
  }

  /** Find the first loaded device that satisfies a predicate, e.g. "any
   *  plugin providing an ObjectDetector". Lets the pipeline consume a
   *  capability without knowing which plugin supplies it. */
  findDevice<T>(predicate: (device: DeviceDescriptor) => boolean): T | undefined {
    for (const descriptor of this.allDevices()) {
      if (!predicate(descriptor)) continue;
      const live = this.getDevice<T>(descriptor.id);
      if (live) return live;
    }
    return undefined;
  }

  getRoutes(): PluginRoute[] {
    return this.routes;
  }

  pluginIds(): string[] {
    return [...this.loaded.keys()];
  }

  async unloadAll(): Promise<void> {
    for (const [id, entry] of this.loaded) {
      for (const dispose of entry.disposers) dispose();
      try {
        await entry.plugin.onUnload?.();
      } catch (err) {
        this.opts.logger.warn(`plugin ${id} onUnload failed: ${(err as Error).message}`);
      }
    }
    this.loaded.clear();
    this.routes = [];
  }
}
