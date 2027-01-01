import {
  DeviceInterface,
  type DetectionEvent,
  type DeviceDescriptor,
  type FaceSighting,
  type Logger,
  type PlateReadEvent,
  type PluginHost,
  type MagpiePlugin,
} from '@magpie/sdk';

interface MqttSettings {
  /** Broker URL, e.g. mqtt://homeassistant.local:1883 */
  url?: string;
  username?: string;
  password?: string;
  /** Topic prefix for Magpie's own topics. */
  topicPrefix?: string;
  /** Prefix Home Assistant watches for MQTT discovery. Only change this if
   *  you changed it in HA too. */
  discoveryPrefix?: string;
  /** Publish a JPEG to an MQTT camera entity on each event. Convenient, but
   *  it pushes image payloads through the broker, so it is off by default. */
  publishSnapshots?: boolean;
  /** Labels to create an occupancy sensor for. Defaults to the detect labels. */
  labels?: string[];
}

/** Minimal surface of the mqtt package we rely on. */
interface MqttClient {
  publish(
    topic: string,
    payload: string | Buffer,
    opts?: { qos?: 0 | 1 | 2; retain?: boolean },
    cb?: (err?: Error) => void,
  ): void;
  on(event: 'connect' | 'close' | 'error' | 'reconnect', handler: (arg?: unknown) => void): void;
  end(force?: boolean, opts?: object, cb?: () => void): void;
  connected: boolean;
}
interface MqttModule {
  connect(url: string, options?: Record<string, unknown>): MqttClient;
}

/**
 * Home Assistant bridge over MQTT.
 *
 * Uses MQTT discovery so entities appear in Home Assistant on their own, with
 * no YAML to write on the HA side. That is the whole appeal of bridging over
 * MQTT: you point Magpie at your broker and the cameras simply turn up,
 * grouped per device, with motion and per-label occupancy sensors already
 * wired.
 */
class MqttHaPlugin implements MagpiePlugin {
  readonly id = 'mqtt-ha';
  readonly name = 'Home Assistant (MQTT)';

  private client?: MqttClient;
  private log!: Logger;
  private settings!: MqttSettings;
  private prefix = 'magpie';
  private discoveryPrefix = 'homeassistant';
  private labels: string[] = [];
  private devices: DeviceDescriptor[] = [];
  /** Per camera, which labels are currently present, so an occupancy sensor
   *  only clears once the last object of that label has gone. */
  private occupancy = new Map<string, Map<string, Set<string>>>();
  private clearTimers = new Map<string, NodeJS.Timeout>();

  async onLoad(host: PluginHost): Promise<void> {
    this.log = host.log;
    this.settings = host.settings as MqttSettings;
    this.prefix = this.settings.topicPrefix ?? 'magpie';
    this.discoveryPrefix = this.settings.discoveryPrefix ?? 'homeassistant';
    this.labels = this.settings.labels ?? host.config.detect.labels;

    const url = this.settings.url;
    if (!url) {
      host.log.warn(
        'no broker configured; set plugins["mqtt-ha"].url to mqtt://your-broker:1883 to enable',
      );
      return;
    }

    let mqtt: MqttModule;
    try {
      mqtt = (await import('mqtt')) as unknown as MqttModule;
    } catch {
      host.log.error('the "mqtt" package is not installed; run npm install');
      return;
    }

    const availability = `${this.prefix}/availability`;
    this.client = mqtt.connect(url, {
      username: this.settings.username,
      password: this.settings.password,
      // HA must learn we are gone if the process dies, or every entity stays
      // stuck at its last value forever.
      will: { topic: availability, payload: 'offline', qos: 1, retain: true },
      reconnectPeriod: 5_000,
      clientId: `magpie_${Math.random().toString(16).slice(2, 10)}`,
    });

    this.client.on('connect', () => {
      host.log.info(`connected to broker at ${url}`);
      this.publish(availability, 'online', true);
      // Re-announce on every reconnect: HA may have restarted while we were
      // away and discarded its non-retained view of our entities.
      this.publishDiscovery();
      this.publishAllStates();
    });
    this.client.on('error', (err) => host.log.warn(`broker error: ${String(err)}`));
    this.client.on('close', () => host.log.debug('broker connection closed'));

    host.on('devices.changed', () => this.reannounce(host));

    // A rename has to reach Home Assistant, or the dashboard says one thing
    // and every notification says another. Home Assistant learns a device's
    // name only from discovery, so the only way to rename it is to say it
    // again. The entity ids are keyed on the camera id and do not move.
    host.on('camera.renamed', ({ cameraId, name }) => {
      host.log.info(`renaming ${cameraId} to "${name}" in Home Assistant`);
      this.reannounce(host);
    });

    host.on('camera.motion', (payload) => {
      this.publish(
        `${this.prefix}/${payload.cameraId}/motion`,
        payload.motion ? 'ON' : 'OFF',
        true,
      );
      this.publish(
        `${this.prefix}/${payload.cameraId}/motion/magnitude`,
        payload.magnitude.toFixed(5),
        true,
      );
    });

    host.on('camera.state', (payload) => {
      this.publish(`${this.prefix}/${payload.cameraId}/status`, payload.status, true);
    });

    host.on('event.new', (event) => this.onEvent(event, true));
    host.on('event.update', (event) => this.onEvent(event, true));
    host.on('event.end', (event) => this.onEvent(event, false));

    host.on('plate.read', (reading) => this.onPlate(reading));
    host.on('face.recognised', (sighting) => this.onFace(sighting));
    host.on('face.unknown', (sighting) => this.onFace(sighting));

    // The picture, where it has been asked for.
    //
    // The camera entity has been announced since this plugin was written,
    // and until 2.12.0 nothing was ever published to its topic: turning
    // publishSnapshots on produced a camera in Home Assistant that was
    // permanently blank, which is worse than not offering it at all.
    //
    // This is the snapshot the face pass chose — the held frame the person
    // was actually found in — so the picture on the phone is the one Magpie
    // made its decision from, not a still taken seconds afterwards when the
    // drive is empty again.
    if (this.settings.publishSnapshots) {
      host.on('event.snapshot', ({ cameraId, jpeg }) => this.onSnapshot(cameraId, jpeg));
    }

    // Seed the device list from config so discovery can run even before the
    // camera plugin has reported in.
    this.devices = host.config.cameras.map((camera) => ({
      id: camera.id,
      name: camera.name,
      interfaces: [DeviceInterface.VideoCamera, DeviceInterface.MotionSensor],
    }));
  }

  /** Track per-label occupancy and publish the full event as JSON.
   *
   *  The JSON topic is the useful one for automations: it carries the label,
   *  score and zones together, so a template can act on "person in driveway"
   *  rather than needing several entities correlated by timestamp. */
  private onEvent(event: DetectionEvent, present: boolean): void {
    const base = `${this.prefix}/${event.cameraId}`;
    this.publish(`${base}/events`, JSON.stringify(event), false);

    let perCamera = this.occupancy.get(event.cameraId);
    if (!perCamera) {
      perCamera = new Map();
      this.occupancy.set(event.cameraId, perCamera);
    }
    let holders = perCamera.get(event.label);
    if (!holders) {
      holders = new Set();
      perCamera.set(event.label, holders);
    }

    if (present) holders.add(event.id);
    else holders.delete(event.id);

    const topic = `${base}/${sanitise(event.label)}/occupancy`;
    const key = `${event.cameraId}:${event.label}`;

    if (holders.size > 0) {
      const timer = this.clearTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        this.clearTimers.delete(key);
      }
      this.publish(topic, 'ON', true);
      this.publish(`${base}/${sanitise(event.label)}/score`, event.topScore.toFixed(3), true);
      if (event.zones.length) {
        this.publish(`${base}/${sanitise(event.label)}/zones`, JSON.stringify(event.zones), true);
      }
    } else {
      // Short hold before clearing. A detector dropping an object for a frame
      // or two would otherwise flap the sensor, and flapping sensors make
      // Home Assistant automations fire twice.
      if (this.clearTimers.has(key)) return;
      const timer = setTimeout(() => {
        this.clearTimers.delete(key);
        if ((this.occupancy.get(event.cameraId)?.get(event.label)?.size ?? 0) === 0) {
          this.publish(topic, 'OFF', true);
        }
      }, 3_000);
      timer.unref();
      this.clearTimers.set(key, timer);
    }
  }

  /**
   * Announce every entity via MQTT discovery.
   *
   * Each camera becomes one HA device with several entities beneath it, so the
   * HA UI groups them sensibly instead of scattering twenty loose sensors.
   */
  /** Rebuild the device list from the config and say it all again. */
  private reannounce(host: { config: { cameras: Array<{ id: string; name: string }> } }): void {
    this.devices = host.config.cameras.map((camera) => ({
      id: camera.id,
      name: camera.name,
      interfaces: [DeviceInterface.VideoCamera, DeviceInterface.MotionSensor],
    }));
    this.publishDiscovery();
  }

  private publishDiscovery(): void {
    const availability = `${this.prefix}/availability`;

    for (const device of this.devices) {
      const nodeId = sanitise(device.id);
      const deviceBlock = {
        identifiers: [`magpie_${nodeId}`],
        name: device.name,
        manufacturer: 'Magpie',
        model: device.model ?? 'Camera',
        sw_version: '0.1.0',
      };
      const common = {
        availability_topic: availability,
        payload_available: 'online',
        payload_not_available: 'offline',
        device: deviceBlock,
      };

      this.announce('binary_sensor', nodeId, 'motion', {
        ...common,
        name: 'Motion',
        unique_id: `magpie_${nodeId}_motion`,
        state_topic: `${this.prefix}/${device.id}/motion`,
        payload_on: 'ON',
        payload_off: 'OFF',
        device_class: 'motion',
      });

      for (const label of this.labels) {
        const slug = sanitise(label);
        this.announce('binary_sensor', nodeId, `${slug}_occupancy`, {
          ...common,
          name: `${titleCase(label)} detected`,
          unique_id: `magpie_${nodeId}_${slug}_occupancy`,
          state_topic: `${this.prefix}/${device.id}/${slug}/occupancy`,
          payload_on: 'ON',
          payload_off: 'OFF',
          device_class: label === 'person' ? 'occupancy' : 'motion',
        });
      }

      // Who, not merely whether.
      //
      // Two entities rather than one, because they answer different
      // questions. The sensor is the current answer and is retained, so it
      // survives a restart and reads correctly on a dashboard. But a sensor
      // only triggers an automation when its state CHANGES, and the same
      // person arriving twice running does not change it — so the same
      // sighting also goes out as an event, which fires every time.
      this.announce('sensor', nodeId, 'last_person', {
        ...common,
        name: 'Last person',
        unique_id: `magpie_${nodeId}_last_person`,
        state_topic: `${this.prefix}/${device.id}/person/last`,
        json_attributes_topic: `${this.prefix}/${device.id}/person/attributes`,
        icon: 'mdi:account-eye',
      });

      // Plates, on the same split and for the same reason: the sensor is the
      // standing answer to "what was last on the drive", the event fires even
      // when the same car comes back twice.
      this.announce('sensor', nodeId, 'last_plate', {
        ...common,
        name: 'Last plate',
        unique_id: `magpie_${nodeId}_last_plate`,
        state_topic: `${this.prefix}/${device.id}/plate/last`,
        json_attributes_topic: `${this.prefix}/${device.id}/plate/attributes`,
        icon: 'mdi:car-search',
      });

      this.announce('event', nodeId, 'plate', {
        ...common,
        name: 'Plate',
        unique_id: `magpie_${nodeId}_plate`,
        state_topic: `${this.prefix}/${device.id}/plate/event`,
        event_types: ['read'],
      });

      this.announce('event', nodeId, 'face', {
        ...common,
        name: 'Face',
        unique_id: `magpie_${nodeId}_face`,
        state_topic: `${this.prefix}/${device.id}/person/event`,
        event_types: ['recognised', 'unknown'],
      });

      this.announce('sensor', nodeId, 'status', {
        ...common,
        name: 'Status',
        unique_id: `magpie_${nodeId}_status`,
        state_topic: `${this.prefix}/${device.id}/status`,
        // A diagnostic entity is tucked away in HA's device page rather than
        // cluttering the dashboard.
        entity_category: 'diagnostic',
      });

      if (this.settings.publishSnapshots) {
        this.announce('camera', nodeId, 'snapshot', {
          ...common,
          name: 'Last detection',
          unique_id: `magpie_${nodeId}_snapshot`,
          topic: `${this.prefix}/${device.id}/snapshot`,
          image_encoding: 'b64',
        });
      }
    }

    if (this.devices.length) {
      this.log.info(`published discovery for ${this.devices.length} camera(s)`);
    }
  }

  private publishAllStates(): void {
    for (const device of this.devices) {
      // Default everything to off on connect, so HA never shows a stale "on"
      // inherited from a previous run.
      this.publish(`${this.prefix}/${device.id}/motion`, 'OFF', true);
      for (const label of this.labels) {
        this.publish(`${this.prefix}/${device.id}/${sanitise(label)}/occupancy`, 'OFF', true);
      }
    }
  }

  /** A plate on its way to Home Assistant.
   *
   *  The confidence travels with the text for the same reason it does with a
   *  name: 12D12345 read at 41% and the same plate read at 94% are not the
   *  same claim, and a notification that renders them identically invites the
   *  reader to trust both equally. */
  private onPlate(reading: PlateReadEvent): void {
    const attributes = {
      plate: reading.text,
      name: reading.name ?? null,
      known: Boolean(reading.name),
      confidence: Math.round(reading.confidence * 100),
      camera: reading.cameraId,
      event_id: reading.eventId,
      at: new Date(reading.at).toISOString(),
    };

    // The name is the state where there is one, because "Our car" is what a
    // notification should read out and what a dashboard should show. The
    // characters never stop travelling alongside it: a name is a claim about
    // which car this is, and an automation or a person checking that claim
    // needs the plate it was made from.
    const state = reading.name ?? reading.text;

    // Retained: a standing answer to "what was last on the drive", which
    // should still read correctly after Home Assistant restarts.
    this.publish(`${this.prefix}/${reading.cameraId}/plate/last`, state, true);
    this.publish(
      `${this.prefix}/${reading.cameraId}/plate/attributes`,
      JSON.stringify(attributes),
      true,
    );
    // Not retained: an event is a thing that happened, and replaying it on
    // every reconnect would fire every automation listening for a car.
    this.publish(
      `${this.prefix}/${reading.cameraId}/plate/event`,
      JSON.stringify({ event_type: 'read', ...attributes }),
      false,
    );
  }

  /** A face, named or not, on its way to Home Assistant.
   *
   *  The confidence travels with the name on purpose. A match at 47% and a
   *  match at 95% are not the same claim, and a notification that renders
   *  them identically invites the reader to trust both equally. */
  private onFace(sighting: FaceSighting): void {
    const known = Boolean(sighting.name);
    // "Stranger", not "Unknown". Home Assistant already uses `unknown` for an
    // entity it has no value for, and on the device page the two render
    // identically — so a sensor that had never heard from Magpie looked
    // exactly like one reporting somebody it could not place. An automation
    // comparing the state could not tell them apart either.
    const name = sighting.name ?? 'Stranger';
    const confidence =
      sighting.similarity === undefined ? null : Math.round(sighting.similarity * 100);

    const attributes = {
      name,
      known,
      confidence,
      event_id: sighting.eventId,
      at: new Date(sighting.at).toISOString(),
    };

    // Retained: this is a standing answer to "who was last seen here", and it
    // should still read correctly after Home Assistant restarts.
    this.publish(`${this.prefix}/${sighting.cameraId}/person/last`, name, true);
    this.publish(
      `${this.prefix}/${sighting.cameraId}/person/attributes`,
      JSON.stringify(attributes),
      true,
    );

    // Not retained: an event is a thing that happened, and replaying last
    // night's arrival to Home Assistant every time it reconnects would be a
    // lie about the present.
    this.publish(
      `${this.prefix}/${sighting.cameraId}/person/event`,
      JSON.stringify({ event_type: known ? 'recognised' : 'unknown', ...attributes }),
      false,
    );
  }

  private announce(
    component: string,
    nodeId: string,
    objectId: string,
    payload: Record<string, unknown>,
  ): void {
    const topic = `${this.discoveryPrefix}/${component}/magpie_${nodeId}/${objectId}/config`;
    // Discovery messages are retained so HA picks them up whenever it starts,
    // not only when Magpie happens to be connecting.
    this.publish(topic, JSON.stringify(payload), true);
  }

  /**
   * Put one camera's latest picture on its MQTT camera topic.
   *
   * Base64 because that is what the discovery block declares with
   * `image_encoding: 'b64'`, and retained so a phone opening the
   * notification a minute later still has something to show rather than a
   * grey box.
   *
   * Retaining an image does mean the broker holds the most recent frame of
   * each camera on disk. That is the trade this setting exists to let
   * somebody refuse, which is why it stays off until asked for.
   */
  private onSnapshot(cameraId: string, jpeg: Buffer): void {
    const known = this.devices.some((device) => device.id === cameraId);
    if (!known) return;
    this.publish(`${this.prefix}/${cameraId}/snapshot`, jpeg.toString('base64'), true);
  }

  private publish(topic: string, payload: string | Buffer, retain: boolean): void {
    if (!this.client?.connected) return;
    this.client.publish(topic, payload, { qos: 0, retain }, (err) => {
      if (err) this.log.debug(`publish to ${topic} failed: ${err.message}`);
    });
  }

  async onUnload(): Promise<void> {
    for (const timer of this.clearTimers.values()) clearTimeout(timer);
    this.clearTimers.clear();
    if (!this.client) return;
    // Mark ourselves offline explicitly; the will message only fires on an
    // unclean disconnect.
    this.publish(`${this.prefix}/availability`, 'offline', true);
    await new Promise<void>((resolve) => {
      this.client!.end(false, {}, () => resolve());
      setTimeout(resolve, 2_000);
    });
  }
}

/** MQTT topic segments and HA object ids both dislike spaces and slashes. */
function sanitise(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, '_');
}

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export default function createPlugin(): MagpiePlugin {
  return new MqttHaPlugin();
}
