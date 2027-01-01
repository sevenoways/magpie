import type { Face } from './yunet.js';
import type { RgbImage } from './recogniser.js';

/**
 * Putting a face the right way up before asking who it is.
 *
 * SFace was not trained on "a square around a head". It was trained on crops
 * that have been rotated, scaled and shifted so that the eyes, the nose and
 * the corners of the mouth land on five fixed spots — the same five spots for
 * every face it has ever seen. OpenCV's own SFace wrapper does this in
 * `alignCrop` and treats it as part of the model, not as a refinement.
 *
 * Magpie was not doing it. The detector decoded five landmarks per face,
 * those landmarks were carried all the way through `unletterbox`, and then
 * `cropFace` cut an axis-aligned square and threw them away. So a head tilted
 * thirty degrees, or turned far enough that the eyes are not level, was
 * embedded as a different arrangement of features from the same person facing
 * square on — and the cosine similarity between the two is not the number the
 * threshold was chosen against.
 *
 * That is why this lives in its own file and is tested against hand-computed
 * values: it is the step between "there is a face here" and "this is who it
 * is", and when it is subtly wrong nothing fails, everything just slowly
 * stops matching.
 */

/**
 * Where the five landmarks belong in a 112x112 crop.
 *
 * ArcFace's template, which is what SFace inherited, in the order YuNet
 * reports: the subject's right eye first — which is on the *left* of the
 * picture, hence the smaller x — then their left eye, the nose, and the two
 * corners of the mouth.
 *
 * These are not round numbers and should not be tidied into any. They are the
 * mean landmark positions of the training set, and a crop aligned to anything
 * else is a crop the model has never seen.
 */
export const TEMPLATE_112: ReadonlyArray<{ x: number; y: number }> = [
  { x: 38.2946, y: 51.6963 },
  { x: 73.5318, y: 51.5014 },
  { x: 56.0252, y: 71.7366 },
  { x: 41.5493, y: 92.3655 },
  { x: 70.7299, y: 92.2041 },
];

/**
 * A rotation, a uniform scale and a shift, as four numbers.
 *
 * Written `[a, -b; b, a]` with a translation, which is a similarity transform
 * and nothing more. Deliberately not a full affine: six free parameters would
 * let the fit shear and stretch the face to hit the template exactly, which
 * reads as a better fit and is in fact the model being handed a face that has
 * been squashed into somebody else's proportions.
 */
export interface Similarity {
  a: number;
  b: number;
  tx: number;
  ty: number;
}

/**
 * The best similarity transform taking one set of points onto another.
 *
 * Least squares in closed form. Writing the rotation-and-scale as the complex
 * number `a + bi` makes the normal equations separable, so this is two sums
 * and a division rather than a singular value decomposition — and, unlike the
 * general affine solution, it cannot come back with a reflection, which would
 * quietly mirror every face.
 */
export function similarityFrom(
  source: ReadonlyArray<{ x: number; y: number }>,
  target: ReadonlyArray<{ x: number; y: number }>,
): Similarity | undefined {
  const n = Math.min(source.length, target.length);
  if (n < 2) return undefined;

  let sx = 0;
  let sy = 0;
  let tx = 0;
  let ty = 0;
  for (let i = 0; i < n; i += 1) {
    sx += source[i]!.x;
    sy += source[i]!.y;
    tx += target[i]!.x;
    ty += target[i]!.y;
  }
  sx /= n;
  sy /= n;
  tx /= n;
  ty /= n;

  let dot = 0;
  let cross = 0;
  let norm = 0;
  for (let i = 0; i < n; i += 1) {
    const px = source[i]!.x - sx;
    const py = source[i]!.y - sy;
    const qx = target[i]!.x - tx;
    const qy = target[i]!.y - ty;
    dot += px * qx + py * qy;
    cross += px * qy - py * qx;
    norm += px * px + py * py;
  }

  // Every landmark on one spot. Real on a face four pixels wide, and a
  // division by it produces infinities that sample the whole image as black.
  if (norm < 1e-6) return undefined;

  const a = dot / norm;
  const b = cross / norm;
  return { a, b, tx: tx - (a * sx - b * sy), ty: ty - (b * sx + a * sy) };
}

/** How far the transform turns the face, in degrees, for the log. */
export function rollOf(transform: Similarity): number {
  return (Math.atan2(transform.b, transform.a) * 180) / Math.PI;
}

/** How much it enlarges it. Under 1 means the face was bigger than the crop. */
export function scaleOf(transform: Similarity): number {
  return Math.hypot(transform.a, transform.b);
}

/**
 * Cut an aligned face out of an image, as the planar BGR the embedder wants.
 *
 * Sampled bilinearly rather than by nearest neighbour. The faces that matter
 * here are small — forty or fifty pixels across, enlarged to 112 — and
 * nearest neighbour on an upscale gives the model staircased edges that no
 * camera ever produced. It costs four reads instead of one.
 */
export function alignedCrop(
  image: RgbImage,
  landmarks: ReadonlyArray<{ x: number; y: number }>,
  size = 112,
  template: ReadonlyArray<{ x: number; y: number }> = TEMPLATE_112,
): Float32Array | undefined {
  if (landmarks.length < template.length) return undefined;

  // Solved the other way round — template onto face — so that filling the
  // crop is a forward map per destination pixel. Inverting the face-onto-
  // template solution would give the same thing with a reciprocal in it.
  const scaled = template.map((point) => ({ x: (point.x * size) / 112, y: (point.y * size) / 112 }));
  const transform = similarityFrom(scaled, landmarks.slice(0, template.length));
  if (!transform) return undefined;
  if (!Number.isFinite(transform.a) || !Number.isFinite(transform.b)) return undefined;

  const chw = new Float32Array(3 * size * size);
  const plane = size * size;
  const { a, b, tx, ty } = transform;

  for (let v = 0; v < size; v += 1) {
    for (let u = 0; u < size; u += 1) {
      const x = a * u - b * v + tx;
      const y = b * u + a * v + ty;
      const to = v * size + u;
      // Outside the frame stays black, as the square crop did: a repeated
      // edge pixel invents cheekbone where there is only sky.
      if (x < 0 || y < 0 || x > image.width - 1 || y > image.height - 1) continue;

      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const x1 = Math.min(x0 + 1, image.width - 1);
      const y1 = Math.min(y0 + 1, image.height - 1);
      const fx = x - x0;
      const fy = y - y0;

      const i00 = (y0 * image.width + x0) * 3;
      const i10 = (y0 * image.width + x1) * 3;
      const i01 = (y1 * image.width + x0) * 3;
      const i11 = (y1 * image.width + x1) * 3;

      for (let channel = 0; channel < 3; channel += 1) {
        const top =
          (image.data[i00 + channel] ?? 0) * (1 - fx) + (image.data[i10 + channel] ?? 0) * fx;
        const bottom =
          (image.data[i01 + channel] ?? 0) * (1 - fx) + (image.data[i11 + channel] ?? 0) * fx;
        // The frames are RGB and the model wants BGR, so channel 0 is
        // written last.
        chw[(2 - channel) * plane + to] = top * (1 - fy) + bottom * fy;
      }
    }
  }

  return chw;
}

/**
 * Whether a face's landmarks are worth aligning to.
 *
 * A detection can clear the score threshold and still report five points in a
 * heap, or with the eyes below the mouth, when what it found was a wheel arch
 * or a patch of gravel. Aligning to those produces a crop of whatever happens
 * to be nearby, rotated to an arbitrary angle, and the embedder will dutifully
 * turn it into numbers. Falling back to the plain square crop is the safer
 * answer, so this says when to.
 */
export function landmarksUsable(face: Face): boolean {
  const points = face.landmarks;
  if (points.length < 5) return false;
  if (points.some((point) => !Number.isFinite(point.x) || !Number.isFinite(point.y))) return false;

  const [rightEye, leftEye, , rightMouth, leftMouth] = points as Array<{ x: number; y: number }>;
  if (!rightEye || !leftEye || !rightMouth || !leftMouth) return false;

  // The eyes have to be far enough apart to define a direction at all. A
  // fifth of the box is already a face turned almost fully away.
  const eyeGap = Math.hypot(leftEye.x - rightEye.x, leftEye.y - rightEye.y);
  if (eyeGap < face.width * 0.2) return false;

  // And the mouth has to be below the eyes. Upside down is not a pose people
  // walk up a drive in; it is a bad detection.
  const eyeY = (rightEye.y + leftEye.y) / 2;
  const mouthY = (rightMouth.y + leftMouth.y) / 2;
  return mouthY > eyeY;
}
