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
import { startMemoryWatch } from './memory.js';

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

  // Three settings can be overridden by the environment, because they are the
  // ones a container has to decide for itself: where the footage goes, which
  // port its supervisor expects to find us on, and how loud to be. Everything
  // else stays in the config file, where it can be read and reviewed.
  if (process.env.MAGPIE_DATA_DIR) config.dataDir = process.env.MAGPIE_DATA_DIR;
  const envLevel = process.env.MAGPIE_LOG_LEVEL;
  if (envLevel) {
    if (envLevel === 'debug' || envLevel === 'info' || envLevel === 'warn' || envLevel === 'error') {
      config.logLevel = envLevel;
      logger.setLevel(envLevel);
    } else {
      logger.warn(`ignoring MAGPIE_LOG_LEVEL=${envLevel}: expected debug, info, warn or error`);
    }
  }
  if (process.env.MAGPIE_PORT) {
    const port = Number(process.env.MAGPIE_PORT);
    if (Number.isInteger(port) && port > 0 && port < 65_536) config.port = port;
    else logger.warn(`ignoring MAGPIE_PORT=${process.env.MAGPIE_PORT}: not a port number`);
  }

  // Face recognition, which has no business being set by editing a file the
  // dashboard cannot open and the File editor cannot see. On a supervised
  // install this is a switch in the add-on's own configuration, which is where
  // someone would look for it.
  const faces = process.env.MAGPIE_FACE_RECOGNITION;
  if (faces === 'true' || faces === 'false') {
    const existing = { ...((config.plugins['recognise-faces'] ?? {}) as Record<string, unknown>) };
    if (faces === 'true') {
      existing.enabled = true;
    } else {
      // Removed rather than set to false.
      //
      // `enabled: false` tells the plugin loader not to load the plugin at
      // all, which also removes its HTTP routes — so turning the switch off
      // left the People tab with nothing to ask, and it showed a network
      // error instead of explaining that recognition is off. Absent means
      // "loaded, and doing nothing", which is what off should look like.
      delete existing.enabled;
    }
    config.plugins['recognise-faces'] = existing;
  }

  // Plate reading, a switch for the same reason as the one above: it loads
  // two more models and runs them on every vehicle, so it is a decision worth
  // putting where someone would look for it rather than in a file.
  const plates = process.env.MAGPIE_PLATE_READING;
  if (plates === 'true' || plates === 'false') {
    const existing = { ...((config.plugins['recognise-faces'] ?? {}) as Record<string, unknown>) };
    // Set both ways, unlike `enabled` above: readPlates is the plugin's own
    // setting rather than the loader's, so false here means "loaded, not
    // reading plates" and costs no routes. It also has to be able to
    // overrule a readPlates left true in config.yaml, which is the mistake
    // 3.0.0 made with recording and 3.0.1 had to undo.
    existing.readPlates = plates === 'true';
    config.plugins['recognise-faces'] = existing;
    if (plates === 'true') {
      logger.info('plate reading is on: vehicles will have their plates read');
    }
  }

  // How many unnamed faces to keep, for the same reason as the switch above:
  // it is worth changing before scanning stored footage, and nobody is going
  // to reach config.yaml to do it.
  const maxUnknown = process.env.MAGPIE_MAX_UNKNOWN;
  if (maxUnknown) {
    const faces = Number(maxUnknown);
    if (Number.isInteger(faces) && faces > 0) {
      config.plugins['recognise-faces'] = {
        ...((config.plugins['recognise-faces'] ?? {}) as Record<string, unknown>),
        maxUnknown: faces,
      };
    } else {
      logger.warn(`ignoring MAGPIE_MAX_UNKNOWN=${maxUnknown}: expected a whole number of faces`);
    }
  }

  // How sure the detector must be. Here rather than only in config.yaml for
  // the usual reason, and because this one genuinely needs watching: it was
  // chosen from three samples, between a car front at 0.70 and real faces at
  // 0.87 and 0.93.
  const faceMinScore = process.env.MAGPIE_FACE_MIN_SCORE;
  if (faceMinScore) {
    const score = Number(faceMinScore);
    if (Number.isFinite(score) && score > 0 && score < 1) {
      config.plugins['recognise-faces'] = {
        ...((config.plugins['recognise-faces'] ?? {}) as Record<string, unknown>),
        minScore: score,
      };
    } else {
      logger.warn(`ignoring MAGPIE_FACE_MIN_SCORE=${faceMinScore}: expected a number between 0 and 1`);
    }
  }

  // Whether to hold a connection open to each camera's main stream. A switch
  // because it is the one thing here that costs the *camera* something rather
  // than this machine: two more RTSP connections to an NVR that is already
  // serving its own clients. Turning it off is how you find out whether those
  // connections are what is disturbing the detect streams.
  const warmFrames = process.env.MAGPIE_WARM_FRAMES;
  if (warmFrames === 'true' || warmFrames === 'false') {
    config.plugins['recognise-faces'] = {
      ...((config.plugins['recognise-faces'] ?? {}) as Record<string, unknown>),
      warmFrames: warmFrames === 'true',
    };
  }

  // Detections from the cameras' own AI, by way of Home Assistant. Here for
  // the same reason as the rest: the add-on's options page is the only place
  // on a supervised install anybody can actually reach.
  const cameraDetections = process.env.MAGPIE_CAMERA_DETECTIONS;
  const cameraSensors = process.env.MAGPIE_CAMERA_SENSORS;
  const floodlights = process.env.MAGPIE_FLOODLIGHTS;
  const floodlightSeconds = Number(process.env.MAGPIE_FLOODLIGHT_SECONDS);
  const floodlightCooldown = Number(process.env.MAGPIE_FLOODLIGHT_COOLDOWN);
  if (
    cameraDetections === 'true' ||
    cameraDetections === 'false' ||
    cameraSensors ||
    floodlights
  ) {
    const current = (config.plugins['detect-reolink'] ?? {}) as Record<string, unknown>;
    config.plugins['detect-reolink'] = {
      ...current,
      ...(cameraDetections === 'true' || cameraDetections === 'false'
        ? { enabled: cameraDetections === 'true' }
        : {}),
      ...(cameraSensors ? { sensors: cameraSensors } : {}),
      ...(floodlights ? { floodlights } : {}),
      ...(Number.isFinite(floodlightSeconds) && floodlightSeconds > 0
        ? { floodlightSeconds }
        : {}),
      ...(Number.isFinite(floodlightCooldown) && floodlightCooldown >= 0
        ? { floodlightCooldownSeconds: floodlightCooldown }
        : {}),
    };
  }


  // Magpie's own detector, off by default.
  //
  // It runs on the camera's sub stream, which is the small picture: 640 wide
  // from a camera sending 5120. On the install this was written for those sub
  // streams ran up to 85 seconds behind real time, so the events it produced
  // described a moment that had already passed — and the face path, asked for
  // a frame at that moment, got the wrong one. The camera's own AI decides far
  // better and arrives immediately; detect-reolink listens for it. Turn this on
  // only for a camera that has no detection of its own.
  const ownDetection = process.env.MAGPIE_OWN_DETECTION;
  if (ownDetection === 'true' || ownDetection === 'false') {
    config.detect.enabled = ownDetection === 'true';
  }

  // The broker, from Home Assistant's own MQTT service.
  //
  // Recognising a face and telling nobody is half a feature, and this is the
  // half that reaches the house. run.sh exports these whenever the Supervisor
  // has a broker; they are read here rather than written into a config file
  // because config.local.yaml is written once and then belongs to the user,
  // so a broker installed after the first start would otherwise never be
  // picked up. Only a gap is filled: a url set in the config files wins, and
  // credentials are not merged into a connection the user configured.
  const mqttUrl = process.env.MAGPIE_MQTT_URL;
  if (mqttUrl) {
    const current = (config.plugins['mqtt-ha'] ?? {}) as Record<string, unknown>;
    if (!current.url) {
      const username = process.env.MAGPIE_MQTT_USERNAME;
      const password = process.env.MAGPIE_MQTT_PASSWORD;
      config.plugins['mqtt-ha'] = {
        ...current,
        url: mqttUrl,
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
      };
    }
  }

  // Debug crops, for the same reason again: it is a switch you want while
  // something is wrong, and config.yaml is not reachable on a supervised
  // install. Off unless explicitly on, so it cannot be left filling a disk
  // by accident.
  const debugCrops = process.env.MAGPIE_DEBUG_FACE_CROPS;
  if (debugCrops === 'true') {
    config.plugins['recognise-faces'] = {
      ...((config.plugins['recognise-faces'] ?? {}) as Record<string, unknown>),
      debugCrops: true,
    };
  }

  // The picture in notifications, for the same reason: this one is worth
  // switching on from the phone you are being notified on, and config.yaml
  // is not reachable from there. Off unless explicitly on, because it is
  // the setting that decides whether images go through the broker at all.
  // Recording, from the add-on options. Off unless asked for: Magpie is
  // built to sit on an NVR that already records, and writing a second copy
  // of the footage is what 2.0 removed.
  // Explicitly off, not merely absent: the add-on toggle has to be able to
  // say no. A config file left over from before 2.0 can carry
  // `record: {enabled: true}`, and on 3.0.0 that outranked a switch the
  // user could see was off.
  if (process.env.MAGPIE_RECORDING === 'false') {
    config.record.enabled = false;
  }
  if (process.env.MAGPIE_RECORDING === 'true') {
    config.record.enabled = true;
    const dir = process.env.MAGPIE_RECORDING_DIR;
    if (dir) config.record.dir = dir;
    const days = Number(process.env.MAGPIE_RECORDING_RETAIN_DAYS);
    if (Number.isFinite(days) && days > 0) config.record.retainDays = days;
    const free = Number(process.env.MAGPIE_RECORDING_MIN_FREE_GB);
    if (Number.isFinite(free) && free > 0) config.record.minFreeGb = free;
    logger.info(
      `recording to ${config.record.dir ?? config.dataDir}: ` +
        `${config.record.retainDays} day(s), stopping below ${config.record.minFreeGb} GB free`,
    );
  }

  const snapshots = process.env.MAGPIE_NOTIFICATION_SNAPSHOTS;
  if (snapshots === 'true') {
    config.plugins['mqtt-ha'] = {
      ...((config.plugins['mqtt-ha'] ?? {}) as Record<string, unknown>),
      publishSnapshots: true,
    };
  }

  // Retention, for the same reason: on a supervised install this is the
  // difference between a system that prunes and one that fills its disk, and
  // the config file is not reachable from there.
  const retain = process.env.MAGPIE_RETAIN_EVENT_DAYS;
  if (retain) {
    const days = Number(retain);
    if (Number.isFinite(days) && days > 0) config.events.retainDays = days;
    else logger.warn(`ignoring MAGPIE_RETAIN_EVENT_DAYS=${retain}: expected a positive number of days`);
  }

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
  // The database, which may deliberately not be beside the footage.
  //
  // Pointing dataDir at a network share is the normal way to give an NVR room,
  // and it is also the one way to lose everything: SQLite's locking is not
  // reliable over SMB or NFS, and a corrupted database loses every event and
  // every reference to a clip, while the clips themselves are just files that
  // survive anything. So the database can stay on local disk while the footage
  // does not.
  const databaseDir = process.env.MAGPIE_DB_DIR ?? config.databaseDir ?? config.dataDir;
  if (databaseDir !== config.dataDir) {
    await mkdir(databaseDir, { recursive: true });
    logger.info(`database in ${databaseDir}, footage in ${config.dataDir}`);
  }
  const store = new EventStore(databaseDir, logger);

  // Where footage went last time. If it has moved, everything written before
  // the move is stranded — retention only ever looks at the current directory
  // — so the dashboard can offer to clear it rather than leaving tens of
  // gigabytes nobody can reach without a shell.
  const previousDataDir = store.getMeta('dataDir');
  if (previousDataDir && previousDataDir !== config.dataDir) {
    logger.info(
      `footage used to be written to ${previousDataDir}; it is now ${config.dataDir}. ` +
        'The old directory is still on disk and can be cleared from the System tab.',
    );
  }
  store.setMeta('dataDir', config.dataDir);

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
  const cameras = new CameraManager({
    config,
    configFile: file,
    bus,
    store,
    plugins,
    log: logger,
    timeoutFlag,
  });

  // Listening before the plugins load, not after. A plugin that says
  // something as it starts — the face gallery announcing who it holds, so
  // that names nobody knows any more can come off old events — would
  // otherwise say it to an empty room. Wiring is idempotent; startAll calls
  // it again and it does nothing.
  cameras.wireBus();

  await plugins.loadAll();
  if (!plugins.pluginIds().length) {
    logger.warn('no plugins loaded — run `npm run build` so the plugin dist/ folders exist');
  }

  await cameras.startAll();

  // Bridges sync after cameras, so they advertise devices that already exist.
  bus.emit('devices.changed', { count: plugins.allDevices().length });

  const api = new ApiServer({
    config,
    configFile: file,
    databaseDir,
    ...(previousDataDir && previousDataDir !== config.dataDir ? { previousDataDir } : {}),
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

  // Says where memory stands while Magpie can still say anything. An
  // out-of-memory kill arrives as SIGKILL and leaves no trace in this log.
  const stopMemoryWatch = startMemoryWatch({ log: logger, counts: () => cameras.debugCounts() });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received, shutting down`);
    // Order matters: stop producing before stopping consumers, and close the
    // database last so final event writes land.
    stopMemoryWatch();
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
