import { spawn } from 'node:child_process';
import path from 'node:path';

import type { OrtModule, OrtSession } from './recogniser.js';
import {
  OCR_HEIGHT,
  OCR_WIDTH,
  PLATE_DETECT_SIZE,
  PLATE_SLOTS,
  bestPlateBox,
  decodePlate,
  plausiblePlate,
  tidyPlate,
  type PlateReading,
} from './plates.js';

/**
 * Finding a plate and reading it.
 *
 * Two models, on the same split as faces: one says where the plate is, one
 * says what it reads. The arithmetic that interprets either is in plates.ts;
 * this is the part that needs ffmpeg and onnxruntime.
 */

/** A box in the source image, as fractions of its width and height. */
export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlateResult extends PlateReading {
  /** How sure the detector was that this was a plate at all. */
  found: number;
}

/**
 * The grey ffmpeg pads with, matching what the detector was trained on.
 *
 * 114 on all three channels is YOLO's convention, and it is in the model's
 * own preprocessing. Padding with black instead puts a hard edge around
 * every frame, which the detector has never seen.
 */
const PAD = '0x727272';

/** Decode a JPEG to letterboxed RGB for the plate detector. */
function detectArgs(crop?: Region & { source: { width: number; height: number } }): string[] {
  const size = PLATE_DETECT_SIZE;
  const pre = crop
    ? `crop=${Math.round(crop.width * crop.source.width)}:${Math.round(crop.height * crop.source.height)}:` +
      `${Math.round(crop.x * crop.source.width)}:${Math.round(crop.y * crop.source.height)},`
    : '';
  return [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'image2pipe', '-i', 'pipe:0',
    '-vf', pre + `scale=${size}:${size}:force_original_aspect_ratio=decrease,` +
      `pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=${PAD}`,
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ];
}

/**
 * Decode a plate to what the OCR model wants: greyscale, 140x70, squashed.
 *
 * Squashed on purpose, where everything else here letterboxes. The OCR model
 * was trained on plates that fill the frame, so preserving the aspect ratio
 * and padding the sides would leave the characters smaller than anything it
 * has seen.
 */
function ocrArgs(crop: { x: number; y: number; width: number; height: number }): string[] {
  return [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'image2pipe', '-i', 'pipe:0',
    '-vf',
    `crop=${Math.round(crop.width)}:${Math.round(crop.height)}:${Math.round(crop.x)}:${Math.round(crop.y)},` +
      `scale=${OCR_WIDTH}:${OCR_HEIGHT}`,
    '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1',
  ];
}

function runFfmpeg(ffmpegPath: string, args: string[], jpeg: Buffer, timeoutMs = 10_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args);
    const chunks: Buffer[] = [];
    let errors = '';
    let settled = false;
    const finish = (err?: Error, value?: Buffer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value!);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('timed out decoding the frame'));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      errors += chunk.toString();
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code !== 0) finish(new Error(errors.trim().split('\n').pop() ?? `ffmpeg exited ${code}`));
      else finish(undefined, Buffer.concat(chunks));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(jpeg);
  });
}

export class PlateReader {
  private detector?: OrtSession;
  private ocr?: OrtSession;

  constructor(
    private readonly opts: {
      modelsDir: string;
      ffmpegPath: string;
      /** Lowest detector score to treat as a plate. */
      minScore?: number;
    },
  ) {}

  async load(ort: OrtModule): Promise<void> {
    ort.env.logLevel = 'error';
    const options = { executionProviders: ['cpu'], logSeverityLevel: 3 };
    this.detector = await ort.InferenceSession.create(
      path.join(this.opts.modelsDir, 'plate_detection_yolov9t.onnx'),
      options,
    );
    this.ocr = await ort.InferenceSession.create(
      path.join(this.opts.modelsDir, 'plate_ocr_european.onnx'),
      options,
    );
  }

  get ready(): boolean {
    return Boolean(this.detector && this.ocr);
  }

  /**
   * Read the plate on a vehicle.
   *
   * `region` is the vehicle's box in the frame, and passing it is not an
   * optimisation — it is the difference between working and not. A plate is
   * about a hundred pixels across in a 5120-wide panorama, and letterboxing
   * that whole frame into 512 square leaves it eight pixels wide. Cropping
   * to the vehicle first keeps the plate at a size the detector can see.
   */
  async read(
    jpeg: Buffer,
    source: { width: number; height: number },
    region: Region | undefined,
    ort: OrtModule,
  ): Promise<PlateResult | undefined> {
    if (!this.detector || !this.ocr) throw new Error('plate models are not loaded');

    const crop = region ? { ...region, source } : undefined;
    const rgb = await runFfmpeg(this.opts.ffmpegPath, detectArgs(crop), jpeg);
    const size = PLATE_DETECT_SIZE;
    if (rgb.length < size * size * 3) return undefined;

    // HWC bytes to CHW floats in 0..1, which is what the model's own
    // preprocessing does. ffmpeg already hands over RGB, so unlike the
    // reference there is no channel order to reverse.
    const input = new Float32Array(3 * size * size);
    const plane = size * size;
    for (let i = 0; i < plane; i += 1) {
      input[i] = rgb[i * 3]! / 255;
      input[plane + i] = rgb[i * 3 + 1]! / 255;
      input[2 * plane + i] = rgb[i * 3 + 2]! / 255;
    }

    const detected = await this.detector.run({
      images: new ort.Tensor('float32', input, [1, 3, size, size]),
    });
    const output = detected.output0;
    if (!output || !output.dims.length) return undefined;
    const rows = output.dims[0] ?? 0;
    const box = bestPlateBox(output.data as Float32Array, rows, this.opts.minScore ?? 0.4);
    if (!box) return undefined;

    // Back out of the letterbox, into the coordinates of the piece of the
    // original that was handed to ffmpeg.
    const cropW = crop ? crop.width * source.width : source.width;
    const cropH = crop ? crop.height * source.height : source.height;
    const scale = Math.min(size / cropW, size / cropH);
    const padX = (size - cropW * scale) / 2;
    const padY = (size - cropH * scale) / 2;
    const offsetX = crop ? crop.x * source.width : 0;
    const offsetY = crop ? crop.y * source.height : 0;

    // A little margin: the detector's box hugs the plate, and the OCR model
    // was trained on crops with the plate's border still in them.
    const marginX = ((box.x1 - box.x0) / scale) * 0.06;
    const marginY = ((box.y1 - box.y0) / scale) * 0.12;
    const x = offsetX + (box.x0 - padX) / scale - marginX;
    const y = offsetY + (box.y0 - padY) / scale - marginY;
    const width = (box.x1 - box.x0) / scale + marginX * 2;
    const height = (box.y1 - box.y0) / scale + marginY * 2;

    const plate = {
      x: Math.max(0, Math.min(x, source.width - 2)),
      y: Math.max(0, Math.min(y, source.height - 2)),
      width: Math.max(2, Math.min(width, source.width - Math.max(0, x))),
      height: Math.max(2, Math.min(height, source.height - Math.max(0, y))),
    };

    const grey = await runFfmpeg(this.opts.ffmpegPath, ocrArgs(plate), jpeg);
    if (grey.length < OCR_WIDTH * OCR_HEIGHT) return undefined;

    const read = await this.ocr.run({
      input: new ort.Tensor(
        'uint8',
        new Uint8Array(grey.buffer, grey.byteOffset, OCR_WIDTH * OCR_HEIGHT),
        [1, OCR_HEIGHT, OCR_WIDTH, 1],
      ),
    });
    const scores = read.concatenate;
    if (!scores) return undefined;

    const reading = decodePlate(scores.data as Float32Array, PLATE_SLOTS);
    const text = tidyPlate(reading.text);
    if (!plausiblePlate(text)) return undefined;
    return { ...reading, text, found: box.score };
  }
}
