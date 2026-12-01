import path from 'node:path';
import { decodeFaces, type Face, type YunetOutputs } from './yunet.js';
import { normalise } from './people.js';

/**
 * Running the two models.
 *
 * Kept apart from the plugin so the awkward parts — letterboxing, cropping,
 * the colour order each model wants — are in one place and can be reasoned
 * about without a plugin host, a camera or a config file.
 */

const DETECT_SIZE = 640;
const FACE_SIZE = 112;

interface OrtTensor {
  data: Float32Array;
  dims: number[];
}
interface OrtSession {
  inputNames: string[];
  outputNames: string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
}
interface OrtModule {
  InferenceSession: {
    create(path: string, options?: Record<string, unknown>): Promise<OrtSession>;
  };
  Tensor: new (type: string, data: Float32Array, dims: number[]) => OrtTensor;
  env: { logLevel?: string };
}

export interface RgbImage {
  data: Buffer | Uint8Array;
  width: number;
  height: number;
}

export interface RecognisedFace extends Face {
  /** 128 numbers, length-normalised. */
  embedding: number[];
}

export class FaceRecogniser {
  private detector?: OrtSession;
  private embedder?: OrtSession;

  constructor(
    private readonly opts: {
      modelsDir: string;
      /** Lowest detection score to accept. */
      minScore?: number;
    },
  ) {}

  async load(ort: OrtModule): Promise<void> {
    ort.env.logLevel = 'error';
    const options = { executionProviders: ['cpu'], logSeverityLevel: 3 };
    this.detector = await ort.InferenceSession.create(
      path.join(this.opts.modelsDir, 'face_detection_yunet.onnx'),
      options,
    );
    this.embedder = await ort.InferenceSession.create(
      path.join(this.opts.modelsDir, 'face_recognition_sface.onnx'),
      options,
    );
  }

  get ready(): boolean {
    return Boolean(this.detector && this.embedder);
  }

  /** Find every face in an image and embed each one. */
  async recognise(image: RgbImage, ort: OrtModule): Promise<RecognisedFace[]> {
    if (!this.detector || !this.embedder) throw new Error('models are not loaded');

    const letterboxed = letterbox(image, DETECT_SIZE);
    const input = new ort.Tensor('float32', letterboxed.chw, [1, 3, DETECT_SIZE, DETECT_SIZE]);
    const raw = await this.detector.run({ [this.detector.inputNames[0]!]: input });

    const outputs: YunetOutputs = { cls: [], obj: [], bbox: [], kps: [] };
    for (const stride of [8, 16, 32]) {
      outputs.cls.push(raw[`cls_${stride}`]?.data ?? new Float32Array());
      outputs.obj.push(raw[`obj_${stride}`]?.data ?? new Float32Array());
      outputs.bbox.push(raw[`bbox_${stride}`]?.data ?? new Float32Array());
      outputs.kps.push(raw[`kps_${stride}`]?.data ?? new Float32Array());
    }

    const found = decodeFaces(outputs, DETECT_SIZE, DETECT_SIZE, this.opts.minScore ?? 0.6);

    const results: RecognisedFace[] = [];
    for (const face of found) {
      // Back to the original image's coordinates before cropping from it.
      const original = unletterbox(face, letterboxed);
      const crop = cropFace(image, original, FACE_SIZE);
      if (!crop) continue;

      const faceTensor = new ort.Tensor('float32', crop, [1, 3, FACE_SIZE, FACE_SIZE]);
      const embedded = await this.embedder.run({ [this.embedder.inputNames[0]!]: faceTensor });
      const vector = embedded[this.embedder.outputNames[0]!]?.data;
      if (!vector) continue;

      results.push({ ...original, embedding: normalise(vector) });
    }

    return results;
  }
}

interface Letterboxed {
  chw: Float32Array;
  scale: number;
  padX: number;
  padY: number;
}

/**
 * Fit an image into a square without distorting it.
 *
 * Squashing a 16:9 frame into a square makes every face wider than it is, and
 * a model trained on undistorted faces finds fewer of them — and embeds the
 * ones it does find as slightly the wrong person.
 */
export function letterbox(image: RgbImage, size: number): Letterboxed {
  const scale = Math.min(size / image.width, size / image.height);
  const width = Math.round(image.width * scale);
  const height = Math.round(image.height * scale);
  const padX = Math.floor((size - width) / 2);
  const padY = Math.floor((size - height) / 2);

  // Planar, and in the channel order the model was trained on.
  const chw = new Float32Array(3 * size * size);
  const plane = size * size;

  for (let y = 0; y < height; y += 1) {
    const sourceY = Math.min(image.height - 1, Math.floor(y / scale));
    for (let x = 0; x < width; x += 1) {
      const sourceX = Math.min(image.width - 1, Math.floor(x / scale));
      const from = (sourceY * image.width + sourceX) * 3;
      const to = (y + padY) * size + (x + padX);
      // YuNet wants BGR, and the frames arrive as RGB.
      chw[to] = image.data[from + 2] ?? 0;
      chw[plane + to] = image.data[from + 1] ?? 0;
      chw[2 * plane + to] = image.data[from] ?? 0;
    }
  }

  return { chw, scale, padX, padY };
}

/** Undo the letterbox for one face, giving coordinates in the original image. */
export function unletterbox(face: Face, box: Letterboxed): Face {
  const back = (value: number, pad: number): number => (value - pad) / box.scale;
  return {
    ...face,
    x: back(face.x, box.padX),
    y: back(face.y, box.padY),
    width: face.width / box.scale,
    height: face.height / box.scale,
    landmarks: face.landmarks.map((point) => ({
      x: back(point.x, box.padX),
      y: back(point.y, box.padY),
    })),
  };
}

/**
 * Cut a face out and scale it to what the embedder expects.
 *
 * With a margin, because the detector's box stops at the hairline and SFace
 * was trained on crops with a little room around them. Without the margin
 * every embedding is subtly off and nobody matches anybody.
 */
export function cropFace(image: RgbImage, face: Face, size: number, margin = 0.2): Float32Array | undefined {
  const cx = face.x + face.width / 2;
  const cy = face.y + face.height / 2;
  const side = Math.max(face.width, face.height) * (1 + margin);
  if (side < 8) return undefined;

  const left = cx - side / 2;
  const top = cy - side / 2;
  const chw = new Float32Array(3 * size * size);
  const plane = size * size;

  for (let y = 0; y < size; y += 1) {
    const sourceY = Math.round(top + (y / size) * side);
    for (let x = 0; x < size; x += 1) {
      const sourceX = Math.round(left + (x / size) * side);
      const to = y * size + x;
      // Outside the frame is black rather than a repeated edge pixel, which
      // would invent a face that is partly its own reflection.
      if (sourceX < 0 || sourceY < 0 || sourceX >= image.width || sourceY >= image.height) continue;
      const from = (sourceY * image.width + sourceX) * 3;
      chw[to] = image.data[from + 2] ?? 0;
      chw[plane + to] = image.data[from + 1] ?? 0;
      chw[2 * plane + to] = image.data[from] ?? 0;
    }
  }

  return chw;
}
