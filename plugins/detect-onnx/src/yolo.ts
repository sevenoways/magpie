import type { BoundingBox, ObjectDetectionResult } from '@magpie/sdk';
import { COCO_LABELS } from './coco.js';

export interface LetterboxResult {
  /** CHW float32 tensor data, normalised to 0..1, ready for the model. */
  data: Float32Array;
  /** Scale applied to the source image. */
  scale: number;
  /** Padding added on the left and top, in model-input pixels. */
  padX: number;
  padY: number;
}

/**
 * Resize-with-padding into the model's square input.
 *
 * YOLO wants a square input but cameras are 16:9. Stretching to fit distorts
 * everything and measurably hurts accuracy on people, who become short and
 * wide; letterboxing preserves aspect ratio and the padding is reversed when
 * mapping boxes back. Done by hand here rather than via a native image library
 * so the plugin needs no extra binary dependency.
 */
export function letterbox(
  rgb: Buffer,
  srcWidth: number,
  srcHeight: number,
  size: number,
  /** Scratch space to write into, from the caller's pool. Every frame needs a
   *  tensor of exactly the same shape, and allocating a fresh 4.9 MB of it
   *  several times a second is how a 4 GB machine ends up with a 1.9 GB Magpie
   *  and an out-of-memory kill. Reused buffers are refilled completely, so
   *  nothing of the previous frame survives. */
  into?: Float32Array,
): LetterboxResult {
  const scale = Math.min(size / srcWidth, size / srcHeight);
  const newWidth = Math.round(srcWidth * scale);
  const newHeight = Math.round(srcHeight * scale);
  const padX = Math.floor((size - newWidth) / 2);
  const padY = Math.floor((size - newHeight) / 2);

  // CHW layout: all red, then all green, then all blue.
  const needed = 3 * size * size;
  const data = into?.length === needed ? into : new Float32Array(needed);
  const plane = size * size;
  // Neutral grey for the padding. Black would read as a hard edge the model
  // can latch onto.
  data.fill(0.5);

  for (let y = 0; y < newHeight; y++) {
    // Nearest-neighbour sampling. Bilinear would be marginally better but
    // costs far more per frame, and the source is already downscaled.
    const srcY = Math.min(srcHeight - 1, Math.floor(y / scale));
    const dstRow = (y + padY) * size;
    for (let x = 0; x < newWidth; x++) {
      const srcX = Math.min(srcWidth - 1, Math.floor(x / scale));
      const src = (srcY * srcWidth + srcX) * 3;
      const dst = dstRow + x + padX;
      data[dst] = (rgb[src] ?? 0) / 255;
      data[plane + dst] = (rgb[src + 1] ?? 0) / 255;
      data[2 * plane + dst] = (rgb[src + 2] ?? 0) / 255;
    }
  }

  return { data, scale, padX, padY };
}

/**
 * Decode a YOLOv8-style output tensor.
 *
 * Layout is [1, 4 + numClasses, numAnchors]: four box values then one score
 * per class, transposed relative to YOLOv5. Boxes are centre-x, centre-y,
 * width, height in model-input pixels.
 */
export function decodeYolo(opts: {
  output: Float32Array;
  dims: readonly number[];
  letterbox: LetterboxResult;
  inputSize: number;
  minScore: number;
  labels?: string[];
}): ObjectDetectionResult[] {
  const { output, dims, inputSize, minScore } = opts;
  const { scale, padX, padY } = opts.letterbox;

  // dims is [1, channels, anchors].
  const channels = dims[1] ?? 0;
  const anchors = dims[2] ?? 0;
  if (channels < 5 || anchors === 0) return [];
  const numClasses = channels - 4;

  const wanted = opts.labels?.length ? new Set(opts.labels) : undefined;
  const results: ObjectDetectionResult[] = [];

  for (let a = 0; a < anchors; a++) {
    // Find the best class for this anchor before doing any box maths: most
    // anchors are background and bail out here.
    let bestClass = -1;
    let bestScore = minScore;
    for (let c = 0; c < numClasses; c++) {
      const score = output[(4 + c) * anchors + a] ?? 0;
      if (score > bestScore) {
        bestScore = score;
        bestClass = c;
      }
    }
    if (bestClass < 0) continue;

    const label = COCO_LABELS[bestClass];
    if (!label) continue;
    if (wanted && !wanted.has(label)) continue;

    const cx = output[a] ?? 0;
    const cy = output[anchors + a] ?? 0;
    const w = output[2 * anchors + a] ?? 0;
    const h = output[3 * anchors + a] ?? 0;

    // Undo the letterbox, then normalise to 0..1 of the original frame.
    const srcWidth = (inputSize - 2 * padX) / scale;
    const srcHeight = (inputSize - 2 * padY) / scale;
    const x = (cx - w / 2 - padX) / scale;
    const y = (cy - h / 2 - padY) / scale;

    const box: BoundingBox = {
      x: clamp01(x / srcWidth),
      y: clamp01(y / srcHeight),
      width: clamp01(w / scale / srcWidth),
      height: clamp01(h / scale / srcHeight),
    };
    if (box.width <= 0 || box.height <= 0) continue;

    results.push({ label, score: bestScore, box });
  }

  return nonMaxSuppression(results, 0.45);
}

/**
 * Greedy non-maximum suppression, per class.
 *
 * YOLO emits many overlapping boxes for one object. Without this a single
 * person produces a dozen detections, which would then look like a crowd to
 * the tracker and fire a dozen events.
 */
export function nonMaxSuppression(
  results: ObjectDetectionResult[],
  iouThreshold: number,
): ObjectDetectionResult[] {
  const byLabel = new Map<string, ObjectDetectionResult[]>();
  for (const result of results) {
    const list = byLabel.get(result.label);
    if (list) list.push(result);
    else byLabel.set(result.label, [result]);
  }

  const kept: ObjectDetectionResult[] = [];
  for (const list of byLabel.values()) {
    list.sort((a, b) => b.score - a.score);
    const taken: ObjectDetectionResult[] = [];
    for (const candidate of list) {
      let suppressed = false;
      for (const winner of taken) {
        if (overlap(candidate.box, winner.box) > iouThreshold) {
          suppressed = true;
          break;
        }
      }
      if (!suppressed) taken.push(candidate);
    }
    kept.push(...taken);
  }

  // Highest confidence first, and cap the count: more than this from one frame
  // means something has gone wrong, and the tracker gains nothing from the tail.
  return kept.sort((a, b) => b.score - a.score).slice(0, 50);
}

function overlap(a: BoundingBox, b: BoundingBox): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter <= 0) return 0;
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}
