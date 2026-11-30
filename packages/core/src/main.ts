import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { ffmpegVersion, probeRtspTimeoutFlag } from '@magpie/pipeline';
import { ConsoleLogger } from './logger.js';
import { EventBus } from './bus.js';
import { loadConfig } from './config.js';
import { EventStore } from './store.js';
import { PluginManager } from './plugins.js';
import { CameraManager } from './manager.js';
import { ApiServer } from './api.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repository root, from packages/core/dist. */
const ROOT = path.resolve(here, '../../..');

async function main(): Promise<void> {
  const configFile = process.env.MAGPIE_CONFIG ?? path.join(ROOT, 'config', 'config.yaml');
  const logger = new ConsoleLogger('info', 'magpie');

  const { config, file, localFile, overrides, created, warnings } = await loadConfig(configFile);
  logger.setLevel(config.logLevel);

  if (created) {
    logger.info(`wrote a starter config to ${file}`);
    logger.info('add a camera to it, then restart');
  }
  if (localFile) {
    // The paths, never the values: the local file exists precisely because its
    // values are credentials, and this line goes to the log stream the web UI
    // subscribes to.
    logger.info(
      `applied ${overrides.length} override(s) from ${path.basename(localFile)}` +
        (overrides.length ? `: ${overrides.join(', ')}` : ''),
    );
  }
  for (const warning of warnings) logger.warn(`config: ${warning}`);

  // Resolve dataDir relative to the repo root, not the process cwd, so the
  // server behaves the same however it was launched.
  config.dataDir = path.isAbsolute(config.dataDir)
    ? config.dataDir
    : path.resolve(ROOT, config.dataDir);
  await mkdir(config.dataDir, { recursive: true });

  const version = await ffmpegVersion(config.ffmpegPath);
  if (!version) {
    logger.error(
      `ffmpeg not usable at "${config.ffmpegPath}". Install it, or set ffmpegPath in ${file}.`,
    );
    process.exitCode = 1;
    return;
  }
  logger.info(version);

  // Probed once: the RTSP timeout option was renamed between ffmpeg releases,
  // and guessing wrong fails every camera.
  const timeoutFlag = await probeRtspTimeoutFlag(config.ffmpegPath);
  logger.debug(`rtsp timeout flag: ${timeoutFlag ?? 'unsupported, omitting'}`);

  const bus = new EventBus();
  const store = new EventStore(config.dataDir, logger);

  // Mirror log lines onto the bus so the web UI can show them live.
  logger.addSink((entry) => bus.emit('log', entry));

  const plugins = new PluginManager({
    pluginsDir: path.join(ROOT, 'plugins'),
    dataDir: config.dataDir,
    rootDir: ROOT,
    config,
    bus,
    logger,
  });
  await plugins.loadAll();
  if (!plugins.pluginIds().length) {
    logger.warn('no plugins loaded — run `npm run build` so the plugin dist/ folders exist');
  }

  const cameras = new CameraManager({ config, bus, store, plugins, log: logger, timeoutFlag });
  await cameras.startAll();

  // Bridges sync after cameras, so they advertise devices that already exist.
  bus.emit('devices.changed', { count: plugins.allDevices().length });

  const api = new ApiServer({
    config,
    configFile: file,
    bus,
    store,
    cameras,
    plugins,
    log: logger,
    webDir: path.join(ROOT, 'packages', 'web', 'dist'),
  });
  await api.start();

  logger.info(
    `magpie ready — ${config.cameras.length} camera(s), ${plugins.pluginIds().length} plugin(s)`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received, shutting down`);
    // Order matters: stop producing before stopping consumers, and close the
    // database last so final event writes land.
    await cameras.stopAll();
    await plugins.unloadAll();
    await api.stop();
    store.close();
    logger.info('stopped cleanly');
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // A rejection that reaches here is a bug, but taking the NVR down because
  // one camera's promise failed is worse than logging it.
  process.on('unhandledRejection', (reason) => {
    logger.error(`unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
  });
}

main().catch((err: unknown) => {
  // Startup failures are usually things the user can fix — a busy port, a
  // missing ffmpeg, a malformed config — so lead with the message. The stack
  // is only useful when debugging Magpie itself.
  const message = err instanceof Error ? err.message : String(err);
  console.error(`magpie failed to start: ${message}`);
  if (process.env.MAGPIE_DEBUG && err instanceof Error && err.stack) {
    console.error(err.stack);
  }
  process.exit(1);
});
