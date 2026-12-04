import { access } from 'node:fs/promises';
import path from 'node:path';
import {
  DeviceInterface,
  type Logger,
  type ObjectDetector,
  type ObjectDetectorInput,
  type ObjectDetectionResult,
  type PluginHost,
  type MagpiePlugin,
} from '@magpie/sdk';
import { COCO_LABELS } from './coco.js';
import { decodeYolo, letterbox } from './yolo.js';

interface OnnxSettings {
  /** Path to a YOLOv8 .onnx export. Relative paths resolve from the repo root. */
  model?: string;
  /** Model input size. YOLOv8 exports are square; 640 is the standard. */
  inputSize?: number;
  /** Execution providers in order of preference. */
  providers?: string[];
  /** Score floor applied inside the decoder, before the camera's own minScore. */
  minScore?: number;
  /** Threads for the CPU provider. Ignored on CUDA. */
  threads?: number;
}

/** Minimal shape of the bits of onnxruntime-node we use, so this file type
 *  checks without the package installed. */
interface OrtTensorCtor {
  new (type: 'float32', data: Float32Array, dims: number[]): OrtTensor;
}
interface OrtTensor {
  data: Float32Array;
  dims: readonly number[];
}
interface OrtSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release?(): Promise<void>;
}
interface OrtModule {
  Tensor: OrtTensorCtor;
  InferenceSession: {
    create(modelPath: string, options?: Record<string, unknown>): Promise<OrtSession>;
  };
}

const DEFAULT_INPUT_SIZE = 640;

/** How many input tensors to keep for reuse. One per camera running inference
 *  at the same moment; beyond a handful the memory saved is memory held. */
const MAX_SPARE_TENSORS = 4;

/** Optional peer dependency, imported through a variable so the type checker
 *  does not require it to be present. */
const ONNX_RUNTIME_PACKAGE = 'onnxruntime-node';

/**
 * Provider order to try when config does not specify one.
 *
 * On Windows, DirectML is the pragmatic default: the npm package bundles it,
 * so any Direct3D 12 GPU is accelerated with no CUDA toolkit, no cuDNN and no
 * version matching. CUDA is faster on paper but needs a separate native build
 * fetched by a postinstall script and a matching cuDNN on the host, which is
 * a great deal of setup to ask for before the first frame is detected.
 * Elsewhere CUDA is the one worth trying first.
 */
function defaultProviders(): string[] {
  return process.platform === 'win32' ? ['dml', 'cpu'] : ['cuda', 'cpu'];
}

/**
 * ONNX Runtime object detector.
 *
 * Set up so that none of the three things that can be missing — the runtime
 * package, a GPU provider, or the model file — takes the system down. Magpie
 * without a detector is still a working motion-triggered NVR, so a detector
 * that cannot start should say exactly what to do about it and get out of the
 * way, not abort startup.
 */
class OnnxDetector implements ObjectDetector {
  private session?: OrtSession;
  private ort?: OrtModule;
  private inputName = 'images';
  private readonly inputSize: number;
  private readonly minScore: number;
  /** Set once we know initialisation cannot succeed, so we stop retrying and
   *  stop logging the same complaint on every frame. */
  private failed?: string;
  /**
   * Input tensors not currently in flight.
   *
   * One detector serves every camera, and each camera runs its own inference,
   * so a single reusable buffer would be overwritten mid-run by the other
   * camera. A pool is the smallest thing that is still correct: it holds as
   * many buffers as there are concurrent inferences, which is the number of
   * cameras, and never more.
   */
  private spare: Float32Array[] = [];

  constructor(
    private readonly settings: OnnxSettings,
    private readonly log: Logger,
    private readonly rootDir: string,
  ) {
    this.inputSize = settings.inputSize ?? DEFAULT_INPUT_SIZE;
    this.minScore = settings.minScore ?? 0.3;
  }

  /** Resolve the model path, preferring an explicit setting and otherwise
   *  looking where the download script puts it. */
  private modelPath(): string {
    const configured = this.settings.model ?? path.join('models', 'yolov8n.onnx');
    return path.isAbsolute(configured) ? configured : path.resolve(this.rootDir, configured);
  }

  async initialise(): Promise<boolean> {
    if (this.session) return true;
    if (this.failed) return false;

    const modelFile = this.modelPath();
    try {
      await access(modelFile);
    } catch {
      this.failed =
        `model not found at ${modelFile}. Run "npm run model:fetch" to download ` +
        'yolov8n.onnx, or set plugins["detect-onnx"].model in config.yaml.';
      this.log.warn(this.failed);
      this.log.warn('running without object detection — motion events will still work');
      return false;
    }

    try {
      // The specifier goes through a variable on purpose: TypeScript will not
      // try to resolve it, so this plugin compiles whether or not the optional
      // runtime is installed.
      const specifier = ONNX_RUNTIME_PACKAGE;
      this.ort = (await import(specifier)) as unknown as OrtModule;
    } catch {
      this.failed =
        'onnxruntime-node is not installed. Run "npm run detector:install" to add it.';
      this.log.warn(this.failed);
      this.log.warn('running without object detection — motion events will still work');
      return false;
    }

    // Try each provider in turn. A CUDA build that cannot find the right cuDNN
    // fails at session creation, and silently dropping to CPU is much better
    // than refusing to detect anything.
    const providers = this.settings.providers ?? defaultProviders();
    for (const provider of providers) {
      try {
        this.session = await this.ort.InferenceSession.create(modelFile, {
          executionProviders: [provider],
          graphOptimizationLevel: 'all',
          ...(provider === 'cpu' && this.settings.threads
            ? { intraOpNumThreads: this.settings.threads }
            : {}),
        });
        this.inputName = this.session.inputNames[0] ?? 'images';
        this.log.info(
          `detector ready: ${path.basename(modelFile)} on ${provider} ` +
            `(input ${this.inputSize}x${this.inputSize})`,
        );
        return true;
      } catch (err) {
        this.log.warn(`provider "${provider}" unavailable: ${(err as Error).message}`);
      }
    }

    this.failed = `no usable execution provider from [${providers.join(', ')}]`;
    this.log.error(this.failed);
    return false;
  }

  async getSupportedLabels(): Promise<string[]> {
    return [...COCO_LABELS];
  }

  async detect(input: ObjectDetectorInput): Promise<ObjectDetectionResult[]> {
    if (!this.session) {
      const ready = await this.initialise();
      if (!ready) return [];
    }
    const session = this.session!;
    const ort = this.ort!;

    const prepared = letterbox(
      input.rgb,
      input.width,
      input.height,
      this.inputSize,
      this.spare.pop(),
    );
    const tensor = new ort.Tensor('float32', prepared.data, [1, 3, this.inputSize, this.inputSize]);

    let outputs: Record<string, OrtTensor>;
    try {
      outputs = await session.run({ [this.inputName]: tensor });
    } finally {
      // Back in the pool only once the runtime has finished reading it. The
      // decoder below wants the scale and padding, not the pixels, so the
      // buffer is free from here.
      if (this.spare.length < MAX_SPARE_TENSORS) this.spare.push(prepared.data);
    }

    const first = session.outputNames[0];
    const output = first ? outputs[first] : undefined;
    if (!output) {
      this.log.warn('model produced no output tensor');
      return [];
    }

    return decodeYolo({
      output: output.data,
      dims: output.dims,
      letterbox: prepared,
      inputSize: this.inputSize,
      minScore: this.minScore,
      labels: input.labels,
    });
  }

  async dispose(): Promise<void> {
    await this.session?.release?.();
    this.session = undefined;
  }

  get statusMessage(): string {
    if (this.session) return 'ready';
    return this.failed ?? 'not initialised';
  }
}

class OnnxDetectorPlugin implements MagpiePlugin {
  readonly id = 'detect-onnx';
  readonly name = 'ONNX Object Detection';

  private detector?: OnnxDetector;
  private readonly deviceId = 'detector-onnx';

  async onLoad(host: PluginHost): Promise<void> {
    const settings = host.settings as OnnxSettings;
    // storageDir is <dataDir>/plugins/<id>; the repo root is three levels up
    // from there, which is where models/ lives.
    // host.rootDir, not a climb out of storageDir: dataDir is often moved to a
    // bigger disk, and deriving the install root from it sent the detector
    // looking for the model next to the recordings instead.
    this.detector = new OnnxDetector(settings, host.log, host.rootDir);

    host.registerDevices([
      {
        id: this.deviceId,
        name: 'ONNX Detector',
        interfaces: [DeviceInterface.ObjectDetector],
        manufacturer: 'ONNX Runtime',
        model: path.basename(settings.model ?? 'yolov8n.onnx'),
      },
    ]);

    // Warm the session now rather than on the first frame: loading a model and
    // initialising CUDA takes seconds, and paying that during the first real
    // detection means missing the event that triggered it.
    const ready = await this.detector.initialise();
    if (ready) {
      await this.warmUp(host.log);
    }

    host.route('GET', '/status', async () => ({
      body: { status: this.detector?.statusMessage ?? 'unloaded' },
    }));
  }

  /** Run one inference on a blank frame so the first real detection is not
   *  slowed by lazy kernel compilation. */
  private async warmUp(log: Logger): Promise<void> {
    if (!this.detector) return;
    const started = Date.now();
    try {
      await this.detector.detect({
        rgb: Buffer.alloc(640 * 360 * 3),
        width: 640,
        height: 360,
      });
      log.info(`detector warm-up took ${Date.now() - started}ms`);
    } catch (err) {
      log.warn(`detector warm-up failed: ${(err as Error).message}`);
    }
  }

  getDevice(deviceId: string): unknown | undefined {
    return deviceId === this.deviceId ? this.detector : undefined;
  }

  async onUnload(): Promise<void> {
    await this.detector?.dispose();
  }
}

export default function createPlugin(): MagpiePlugin {
  return new OnnxDetectorPlugin();
}
