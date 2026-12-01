/**
 * Decoding YuNet's output into faces.
 *
 * The model does not return boxes. It returns, for each of three strides, a
 * score per anchor, an offset per anchor, and five landmark offsets — about
 * 5,500 anchors in total for a 640x640 input. Turning that into "there is a
 * face here" is this file's whole job, and it is the kind of arithmetic that
 * is wrong in ways that still look plausible: boxes in roughly the right place
 * but a few pixels adrift, which quietly ruins the alignment that recognition
 * depends on.
 *
 * So it is pure, and it is tested against hand-computed values.
 */

export interface Face {
  /** Pixel box in the input image's coordinates. */
  x: number;
  y: number;
  width: number;
  height: number;
  score: number;
  /** Right eye, left eye, nose, right mouth corner, left mouth corner. */
  landmarks: Array<{ x: number; y: number }>;
}

/** The strides YuNet predicts at, smallest first. */
export const STRIDES = [8, 16, 32] as const;

export interface YunetOutputs {
  /** cls_8, cls_16, cls_32 — one score per anchor. */
  cls: Float32Array[];
  /** obj_8, obj_16, obj_32 — one objectness per anchor. */
  obj: Float32Array[];
  /** bbox_8… — four offsets per anchor. */
  bbox: Float32Array[];
  /** kps_8… — ten landmark offsets per anchor. */
  kps: Float32Array[];
}

/**
 * Turn raw outputs into faces, in the coordinates of the model's input.
 *
 * The score is the geometric mean of the classification and objectness heads,
 * which is what OpenCV's own implementation does: either one alone produces
 * confident nonsense on texture that happens to look face-shaped.
 */
export function decodeFaces(
  outputs: YunetOutputs,
  inputWidth: number,
  inputHeight: number,
  minScore = 0.6,
): Face[] {
  const faces: Face[] = [];

  STRIDES.forEach((stride, level) => {
    const cols = Math.floor(inputWidth / stride);
    const rows = Math.floor(inputHeight / stride);
    const cls = outputs.cls[level];
    const obj = outputs.obj[level];
    const bbox = outputs.bbox[level];
    const kps = outputs.kps[level];
    if (!cls || !obj || !bbox || !kps) return;

    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        const index = row * cols + col;
        const score = Math.sqrt(Math.max(0, cls[index] ?? 0) * Math.max(0, obj[index] ?? 0));
        if (score < minScore) continue;

        // Offsets are relative to the anchor's cell, in units of the stride.
        const cx = (col + (bbox[index * 4] ?? 0)) * stride;
        const cy = (row + (bbox[index * 4 + 1] ?? 0)) * stride;
        const w = Math.exp(bbox[index * 4 + 2] ?? 0) * stride;
        const h = Math.exp(bbox[index * 4 + 3] ?? 0) * stride;

        const landmarks: Array<{ x: number; y: number }> = [];
        for (let point = 0; point < 5; point += 1) {
          landmarks.push({
            x: (col + (kps[index * 10 + point * 2] ?? 0)) * stride,
            y: (row + (kps[index * 10 + point * 2 + 1] ?? 0)) * stride,
          });
        }

        faces.push({ x: cx - w / 2, y: cy - h / 2, width: w, height: h, score, landmarks });
      }
    }
  });

  return suppressOverlaps(faces, 0.3);
}

/**
 * Keep the best of each cluster of overlapping boxes.
 *
 * One face lights up anchors at several strides at once, so without this a
 * single person arrives as three or four faces and gets enrolled three or four
 * times under the same name.
 */
export function suppressOverlaps(faces: Face[], threshold: number): Face[] {
  const sorted = [...faces].sort((a, b) => b.score - a.score);
  const kept: Face[] = [];

  for (const candidate of sorted) {
    let overlapped = false;
    for (const existing of kept) {
      if (intersectionOverUnion(candidate, existing) > threshold) {
        overlapped = true;
        break;
      }
    }
    if (!overlapped) kept.push(candidate);
  }

  return kept;
}

export function intersectionOverUnion(a: Face, b: Face): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;

  const overlap = (right - left) * (bottom - top);
  const union = a.width * a.height + b.width * b.height - overlap;
  return union > 0 ? overlap / union : 0;
}
