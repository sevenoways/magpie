import {
  DeviceInterface,
  type ObjectDetector,
  type ObjectDetectionResult,
  type ObjectDetectorInput,
  type PluginHost,
  type MagpiePlugin,
} from '@magpie/sdk';

interface DemoSettings {
  /** Opt in explicitly. Everything this plugin reports is invented, so it
   *  stays out of the way until someone asks for it by name. */
  enabled?: boolean;
  /** Label to emit. */
  label?: string;
  /** Confidence to report. */
  score?: number;
  /** Emit a detection on roughly this fraction of inference calls, 0..1.
   *  Below 1 the tracker's confirmation and timeout logic actually gets
   *  exercised, rather than seeing one unbroken object forever. */
  probability?: number;
  /** Move the box across the frame so the tracker has something to follow. */
  move?: boolean;
}

/**
 * Synthetic detector, for testing the half of the system that has nothing to
 * do with machine learning.
 *
 * Events, snapshots, clip extraction, retention, MQTT discovery and HomeKit
 * motion are all downstream of "a detector said there is a person here". This
 * plugin says exactly that, on a timer, so all of it can be verified before a
 * model is in place or a real camera is wired up — and so a failure can be
 * attributed to the pipeline rather than the model.
 *
 * Disabled by default. It reports detections that are not real, so leaving it
 * on in a working installation would be actively misleading.
 */
class DemoDetector implements ObjectDetector {
  private calls = 0;

  constructor(private readonly settings: DemoSettings) {}

  async getSupportedLabels(): Promise<string[]> {
    return [this.settings.label ?? 'person'];
  }

  async detect(input: ObjectDetectorInput): Promise<ObjectDetectionResult[]> {
    this.calls += 1;
    const probability = this.settings.probability ?? 1;
    // Deterministic rather than random: a test that fails intermittently is
    // worse than no test. With probability 0.5 this emits on every other call.
    if (probability < 1) {
      const period = Math.max(2, Math.round(1 / probability));
      if (this.calls % period !== 0) return [];
    }

    const label = this.settings.label ?? 'person';
    const score = this.settings.score ?? 0.87;

    // A box that drifts left to right, wrapping around. Small steps, so
    // successive frames overlap and the tracker sees one object rather than a
    // stream of new ones.
    const span = 0.6;
    const progress = this.settings.move === false ? 0.2 : ((this.calls * 0.03) % span);

    const requested = input.labels;
    if (requested?.length && !requested.includes(label)) return [];

    return [
      {
        label,
        score,
        box: { x: 0.2 + progress, y: 0.35, width: 0.12, height: 0.4 },
      },
    ];
  }
}

class DemoDetectorPlugin implements MagpiePlugin {
  readonly id = 'detect-demo';
  readonly name = 'Synthetic Detector (testing)';

  private detector?: DemoDetector;
  private readonly deviceId = 'detector-demo';

  async onLoad(host: PluginHost): Promise<void> {
    const settings = host.settings as DemoSettings;

    // Off unless asked for.
    //
    // This plugin invents detections. Loading by default made it the detector
    // on a real system — it registers before the ONNX one, so it won a
    // first-match lookup — and every event on that dashboard was fabricated,
    // at the fixed score this returns, while a perfectly good model sat warm
    // and unused. A tool for exercising the pipeline without a model has no
    // business being the default answer to "detect objects".
    if (settings.enabled !== true) {
      host.log.debug('synthetic detector is off; set plugins["detect-demo"].enabled to use it');
      return;
    }

    this.detector = new DemoDetector(settings);

    host.log.warn(
      'synthetic detector is active: every "detection" it reports is fabricated, ' +
        'including its score. Unset plugins["detect-demo"].enabled for real use.',
    );

    host.registerDevices([
      {
        id: this.deviceId,
        name: 'Synthetic Detector',
        interfaces: [DeviceInterface.ObjectDetector],
        manufacturer: 'Magpie',
        model: 'testing only',
      },
    ]);
  }

  getDevice(deviceId: string): unknown | undefined {
    return deviceId === this.deviceId ? this.detector : undefined;
  }
}

export default function createPlugin(): MagpiePlugin {
  return new DemoDetectorPlugin();
}
