import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DeviceInterface,
  type DeviceDescriptor,
  type Logger,
  type PluginHost,
  type MagpiePlugin,
} from '@magpie/sdk';
import { HomeKitStream, type SessionInfo, type StreamRequest, type StreamOptions } from './streaming.js';

interface HomeKitSettings {
  /** Shown in the Home app when pairing. */
  bridgeName?: string;
  /** Pairing code in the form XXX-XX-XXX. Change it from the default. */
  pincode?: string;
  /** Port HAP listens on. */
  port?: number;
  /** Advertise on a specific interface when the host has several. */
  advertiser?: 'bonjour-hap' | 'ciao' | 'avahi';
  /** Expose live streaming as well as snapshots and motion. */
  streaming?: boolean;
  hardwareEncoder?: 'nvenc' | 'qsv' | 'none';
  /** Copy the camera's h264 rather than re-encoding. Much cheaper, but only
   *  works if the camera's own settings already suit HomeKit. */
  allowCopy?: boolean;
}

/** The parts of hap-nodejs this plugin touches, typed loosely so the file
 *  compiles without the package present. */
/** Optional peer dependencies, imported through variables so the type checker
 *  does not require them to be installed. */
const HAP_PACKAGE = 'hap-nodejs';

interface HapModule {
  uuid: { generate(data: string): string };
  Bridge: new (name: string, uuid: string) => HapBridge;
  Accessory: new (name: string, uuid: string) => HapAccessory;
  Service: Record<string, new (...args: unknown[]) => HapService>;
  Characteristic: Record<string, { UUID: string } & Record<string, unknown>>;
  Categories: Record<string, number>;
  CameraController: new (options: Record<string, unknown>) => unknown;
  SRTPCryptoSuites: Record<string, number>;
  H264Profile: Record<string, number>;
  H264Level: Record<string, number>;
  AudioStreamingCodecType: Record<string, string>;
  AudioStreamingSamplerate: Record<string, number>;
  MDNSAdvertiser: Record<string, string>;
  HAPStorage: { setCustomStoragePath(dir: string): void };
}
interface HapService {
  setCharacteristic(characteristic: unknown, value: unknown): HapService;
  updateCharacteristic(characteristic: unknown, value: unknown): HapService;
  getCharacteristic(characteristic: unknown): { on(event: string, cb: (...a: never[]) => void): unknown };
}
interface HapAccessory {
  UUID: string;
  displayName: string;
  addService(service: HapService): HapService;
  getService(service: unknown): HapService | undefined;
  configureController(controller: unknown): void;
  category: number;
}
interface HapBridge extends HapAccessory {
  addBridgedAccessory(accessory: HapAccessory): void;
  publish(info: Record<string, unknown>): void;
  unpublish(): void;
}

/**
 * HomeKit bridge.
 *
 * The capability most recorders do not attempt: cameras appearing natively in
 * the Home app, with motion notifications that include a thumbnail, and
 * streams you can pull up on an Apple TV. Running it as a bridge rather than one accessory per camera means
 * a single pairing code covers every camera.
 *
 * Status: motion sensors and snapshots are the solid part. Live streaming is
 * implemented (see streaming.ts) but has not been verified against a real Home
 * app from this machine, so treat the first pairing as a test.
 */
class HomeKitPlugin implements MagpiePlugin {
  readonly id = 'homekit';
  readonly name = 'HomeKit';

  private hap?: HapModule;
  private bridge?: HapBridge;
  private log!: Logger;
  private settings!: HomeKitSettings;
  private host!: PluginHost;
  /** cameraId -> motion sensor service, so an event can poke the right one. */
  private motionServices = new Map<string, HapService>();
  private streams = new Map<string, HomeKitStream>();
  private motionResetTimers = new Map<string, NodeJS.Timeout>();

  async onLoad(host: PluginHost): Promise<void> {
    this.host = host;
    this.log = host.log;
    this.settings = host.settings as HomeKitSettings;

    try {
      const specifier = HAP_PACKAGE;
      this.hap = (await import(specifier)) as unknown as HapModule;
    } catch {
      host.log.warn('hap-nodejs is not installed; run "npm run homekit:install" to enable HomeKit');
      return;
    }

    const cameras = host.config.cameras.filter((c) => c.enabled !== false);
    if (!cameras.length) {
      host.log.warn('no cameras to expose to HomeKit');
      return;
    }

    const hap = this.hap;
    const bridgeName = this.settings.bridgeName ?? 'Magpie';

    // There is deliberately no default pairing code. A shipped default is in
    // every copy of this repository, and anyone holding it can pair with the
    // bridge and watch every camera on it, so refusing to publish without one
    // is the only safe behaviour.
    const pincode = this.settings.pincode;
    if (!pincode) {
      // Not an error: a HomeKit bridge nobody has configured is a setting left
      // alone, and logging it in red on every start of an add-on that is
      // working perfectly teaches people to ignore the log.
      host.log.info(
        'HomeKit not published: set plugins.homekit.pincode in config.yaml to a code of your ' +
          'own, eight digits in the form 123-45-678',
      );
      return;
    }
    const rejection = rejectPincode(pincode);
    if (rejection) {
      host.log.error(`HomeKit not published: ${rejection}`);
      return;
    }

    // Persist pairing state in the plugin's own storage directory, so pairings
    // survive restarts and are not scattered through the home folder. This must
    // happen before the bridge is constructed, because hap-nodejs opens its
    // store on first use and will not move afterwards.
    const persistDir = path.join(host.storageDir, 'persist');
    try {
      await fs.mkdir(persistDir, { recursive: true });
      hap.HAPStorage.setCustomStoragePath(persistDir);
    } catch (err) {
      // Not fatal: hap-nodejs falls back to its own default location. Pairings
      // still work, they are just stored outside Magpie's data directory.
      host.log.warn(
        `could not use ${persistDir} for HomeKit pairing state: ${(err as Error).message}`,
      );
    }

    this.bridge = new hap.Bridge(bridgeName, hap.uuid.generate(`magpie:bridge:${bridgeName}`));

    for (const camera of cameras) {
      try {
        this.addCamera(camera.id, camera.name);
      } catch (err) {
        host.log.error(`could not expose ${camera.id} to HomeKit: ${(err as Error).message}`);
      }
    }

    host.on('camera.motion', ({ cameraId, motion }) => this.setMotion(cameraId, motion));
    // An object detection is a far better HomeKit trigger than raw motion, so
    // a confirmed event also pulses the sensor.
    host.on('event.new', ({ cameraId }) => this.pulseMotion(cameraId));

    try {
      this.bridge.publish({
        username: deriveMac(bridgeName),
        pincode,
        port: this.settings.port ?? 51826,
        category: hap.Categories.BRIDGE ?? 2,
        advertiser: this.settings.advertiser
          ? hap.MDNSAdvertiser[this.settings.advertiser.toUpperCase()] ?? undefined
          : undefined,
      });
      // Not the code itself: log lines are streamed to every browser on the
      // System tab, and the code is a credential. It is in their config.yaml.
      host.log.info(
        `HomeKit bridge "${bridgeName}" published; pair with the code from your config`,
      );
    } catch (err) {
      host.log.error(`HomeKit bridge failed to publish: ${(err as Error).message}`);
      return;
    }

    const descriptors: DeviceDescriptor[] = [
      {
        id: 'homekit-bridge',
        name: bridgeName,
        interfaces: [DeviceInterface.Bridge],
        manufacturer: 'Magpie',
        model: 'HomeKit Bridge',
      },
    ];
    host.registerDevices(descriptors);
  }

  private addCamera(cameraId: string, name: string): void {
    const hap = this.hap!;
    const accessory = new hap.Accessory(name, hap.uuid.generate(`magpie:camera:${cameraId}`));
    accessory.category = hap.Categories.CAMERA ?? 17;

    const MotionSensor = hap.Service.MotionSensor;
    if (!MotionSensor) {
      // A hap-nodejs major version that moved or renamed this would otherwise
      // fail with an opaque "not a constructor" at runtime.
      throw new Error('hap-nodejs does not expose Service.MotionSensor');
    }
    const motion = new MotionSensor(name);
    accessory.addService(motion);
    this.motionServices.set(cameraId, motion);

    if (this.settings.streaming !== false) {
      try {
        accessory.configureController(this.buildCameraController(cameraId));
      } catch (err) {
        this.log.warn(
          `streaming not configured for ${cameraId}: ${(err as Error).message}; ` +
            'motion and snapshots still work',
        );
      }
    }

    this.bridge!.addBridgedAccessory(accessory);
    this.log.info(`exposed ${cameraId} to HomeKit`);
  }

  /** Build the HAP CameraController with our snapshot and stream handlers. */
  private buildCameraController(cameraId: string): unknown {
    const hap = this.hap!;
    const sessions = new Map<string, SessionInfo>();

    const delegate = {
      /** HomeKit asks for a still for notifications and the camera tile. We
       *  serve the frame the detection pipeline already decoded, so this costs
       *  no extra camera connection and returns promptly — HomeKit gives up
       *  quickly and shows a grey tile if a snapshot is slow. */
      handleSnapshotRequest: async (
        request: { width: number; height: number },
        callback: (err?: Error | null, buffer?: Buffer) => void,
      ): Promise<void> => {
        try {
          const jpeg = await this.fetchSnapshot(cameraId);
          callback(null, jpeg);
        } catch (err) {
          callback(err as Error);
        }
      },

      prepareStream: (
        request: Record<string, never>,
        callback: (err?: Error | null, response?: unknown) => void,
      ): void => {
        try {
          const prepared = this.prepareStream(request, sessions);
          callback(null, prepared);
        } catch (err) {
          callback(err as Error);
        }
      },

      handleStreamRequest: async (
        request: {
          type: 'start' | 'reconfigure' | 'stop';
          sessionID: string;
          video?: StreamRequest;
        },
        callback: (err?: Error | null) => void,
      ): Promise<void> => {
        try {
          if (request.type === 'start' && request.video) {
            const session = sessions.get(request.sessionID);
            if (!session) throw new Error('unknown HomeKit session');
            const options = await this.streamOptions(cameraId);
            const stream = new HomeKitStream(session, request.video, options);
            stream.start();
            this.streams.set(request.sessionID, stream);
          } else if (request.type === 'stop') {
            this.streams.get(request.sessionID)?.stop();
            this.streams.delete(request.sessionID);
            sessions.delete(request.sessionID);
          }
          callback();
        } catch (err) {
          this.log.warn(`stream request failed: ${(err as Error).message}`);
          callback(err as Error);
        }
      },
    };

    return new hap.CameraController({
      cameraStreamCount: 2,
      delegate,
      streamingOptions: {
        supportedCryptoSuites: [hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          codec: {
            profiles: [hap.H264Profile.MAIN, hap.H264Profile.HIGH],
            levels: [hap.H264Level.LEVEL3_1, hap.H264Level.LEVEL3_2, hap.H264Level.LEVEL4_0],
          },
          resolutions: [
            [1920, 1080, 30],
            [1280, 720, 30],
            [640, 360, 30],
            [320, 180, 30],
          ],
        },
        // Audio is left undeclared rather than half-implemented: HomeKit is
        // strict about codec negotiation, and a wrong answer here breaks the
        // whole stream rather than merely muting it.
      },
    });
  }

  /** Allocate local ports and record the SRTP parameters HomeKit sent. */
  private prepareStream(
    request: Record<string, never>,
    sessions: Map<string, SessionInfo>,
  ): unknown {
    const req = request as unknown as {
      sessionID: string;
      targetAddress: string;
      addressVersion?: 'ipv4' | 'ipv6';
      video: { port: number; srtp_key: Buffer; srtp_salt: Buffer; ssrc?: number };
    };

    const ssrc = Math.floor(Math.random() * 0xffffffff);
    const info: SessionInfo = {
      address: req.targetAddress,
      ipv6: req.addressVersion === 'ipv6',
      videoPort: req.video.port,
      videoReturnPort: req.video.port,
      videoCryptoSuite: 0,
      videoSRTP: Buffer.concat([req.video.srtp_key, req.video.srtp_salt]),
      videoSSRC: ssrc,
    };
    sessions.set(req.sessionID, info);

    return {
      video: {
        port: info.videoPort,
        ssrc,
        srtp_key: req.video.srtp_key,
        srtp_salt: req.video.srtp_salt,
      },
    };
  }

  /** Ask the core's API for the camera's current snapshot.
   *
   *  Going through the HTTP API rather than reaching into the pipeline keeps
   *  this plugin on the same public surface a third-party plugin would use. */
  private async fetchSnapshot(cameraId: string): Promise<Buffer> {
    const port = this.host.config.port;
    const response = await fetch(`http://127.0.0.1:${port}/api/cameras/${cameraId}/snapshot.jpg`);
    if (!response.ok) throw new Error(`snapshot unavailable (${response.status})`);
    return Buffer.from(await response.arrayBuffer());
  }

  private async streamOptions(cameraId: string): Promise<StreamOptions> {
    const camera = this.host.config.cameras.find((c) => c.id === cameraId);
    const options = (camera?.options ?? {}) as { main?: string; streams?: Array<{ url: string }> };
    const url = options.main ?? options.streams?.[0]?.url;
    if (!url) {
      throw new Error(`no main stream URL known for ${cameraId}; HomeKit streaming needs one`);
    }
    return {
      ffmpegPath: this.host.config.ffmpegPath,
      sourceUrl: url,
      transport: 'tcp',
      log: this.log,
      allowCopy: this.settings.allowCopy ?? false,
      hardwareEncoder: this.settings.hardwareEncoder ?? 'none',
    };
  }

  private setMotion(cameraId: string, motion: boolean): void {
    const service = this.motionServices.get(cameraId);
    if (!service || !this.hap) return;
    service.updateCharacteristic(this.hap.Characteristic.MotionDetected, motion);
  }

  /** HomeKit expects a motion sensor to go high then low; a sensor that stays
   *  high produces one notification and then nothing for the rest of the day. */
  private pulseMotion(cameraId: string): void {
    this.setMotion(cameraId, true);
    const existing = this.motionResetTimers.get(cameraId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.motionResetTimers.delete(cameraId);
      this.setMotion(cameraId, false);
    }, 5_000);
    timer.unref();
    this.motionResetTimers.set(cameraId, timer);
  }

  getDevice(deviceId: string): unknown | undefined {
    return deviceId === 'homekit-bridge' ? this.bridge : undefined;
  }

  async onUnload(): Promise<void> {
    for (const timer of this.motionResetTimers.values()) clearTimeout(timer);
    this.motionResetTimers.clear();
    for (const stream of this.streams.values()) stream.stop();
    this.streams.clear();
    try {
      this.bridge?.unpublish();
    } catch (err) {
      this.log?.debug(`unpublish failed: ${(err as Error).message}`);
    }
  }
}

/**
 * Derive a stable pseudo-MAC for the bridge from its name.
 *
 * HomeKit identifies a bridge by this value. It must stay the same across
 * restarts or every pairing is invalidated and the user has to re-add
 * everything, so it is derived from the name rather than generated.
 */
/** HomeKit pairing codes are eight digits as 123-45-678, and HAP forbids the
 *  trivially guessable ones outright. Checking here turns what would be an
 *  unexplained failure to pair, hours later in the Home app, into one line at
 *  startup saying exactly what is wrong. */
const PINCODE_FORMAT = /^\d{3}-\d{2}-\d{3}$/;
const FORBIDDEN_PINCODES = new Set([
  '000-00-000',
  '111-11-111',
  '222-22-222',
  '333-33-333',
  '444-44-444',
  '555-55-555',
  '666-66-666',
  '777-77-777',
  '888-88-888',
  '999-99-999',
  '123-45-678',
  '876-54-321',
]);

/** Returns why the code is unusable, or undefined if it is fine. The message
 *  never quotes the code back, because log lines reach every open browser. */
export function rejectPincode(pincode: string): string | undefined {
  if (!PINCODE_FORMAT.test(pincode)) {
    return 'the configured pairing code is not eight digits in the form 123-45-678';
  }
  if (FORBIDDEN_PINCODES.has(pincode)) {
    return 'HomeKit rejects the configured pairing code as too easily guessed; choose another';
  }
  return undefined;
}

function deriveMac(seed: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const bytes: string[] = [];
  // Locally-administered unicast prefix, so it cannot collide with real
  // hardware on the network.
  bytes.push('02');
  for (let i = 0; i < 5; i++) {
    bytes.push(((hash >>> (i * 5)) & 0xff).toString(16).padStart(2, '0'));
  }
  return bytes.join(':').toUpperCase();
}

export default function createPlugin(): MagpiePlugin {
  return new HomeKitPlugin();
}
