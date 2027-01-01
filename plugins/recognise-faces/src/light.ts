import type { RgbImage } from './recogniser.js';

/**
 * Making the most of the light that was there.
 *
 * Every failure on this camera after dark reads the same in the log —
 * `0 face(s)` — and two opposite things produce it. A person lit from behind
 * by a street lamp is a silhouette: the face occupies maybe thirty levels of
 * grey near the bottom of the range, and the detector, which was trained on
 * faces that use the whole range, finds nothing. A person close enough for
 * the camera's own infrared is the other one: the face is clipped to white
 * and the features have been erased before the picture ever reached Magpie.
 *
 * A linear stretch fixes the first and cannot fix the second. Nothing here
 * can fix the second — clipped is gone, and the answer to it is the camera's
 * night settings, not code. So this does the half that is doable and
 * measures both, which is the part that has been missing: until now there
 * was no way to tell, from a night-time `0 face(s)`, which of the two it was.
 */

export interface Exposure {
  /** Mean luminance, 0-255. */
  mean: number;
  /** The range the picture actually occupies, after trimming outliers. */
  low: number;
  high: number;
  /** Share of pixels at the very top of the range. High means burnt out. */
  clipped: number;
}

/**
 * What the light in a picture is doing.
 *
 * Sampled every fourth pixel in each direction. A 640x640 crop is 409,600
 * pixels and the histogram of a sixteenth of them is the same histogram to
 * well within a grey level, for a sixteenth of the work — and this runs on
 * every face attempt.
 */
export function exposureOf(image: RgbImage, step = 4): Exposure {
  const histogram = new Uint32Array(256);
  let total = 0;
  let sum = 0;

  for (let y = 0; y < image.height; y += step) {
    for (let x = 0; x < image.width; x += step) {
      const at = (y * image.width + x) * 3;
      // Rec. 601 luma, in integers: the picture is 8-bit and a float
      // conversion per pixel buys nothing a histogram bin can hold.
      const luma =
        (((image.data[at] ?? 0) * 299 +
          (image.data[at + 1] ?? 0) * 587 +
          (image.data[at + 2] ?? 0) * 114) /
          1000) |
        0;
      histogram[luma] = (histogram[luma] ?? 0) + 1;
      sum += luma;
      total += 1;
    }
  }

  if (total === 0) return { mean: 0, low: 0, high: 255, clipped: 0 };

  return {
    mean: sum / total,
    low: percentile(histogram, total, 0.01),
    high: percentile(histogram, total, 0.99),
    clipped: (histogram[255] ?? 0) / total,
  };
}

function percentile(histogram: Uint32Array, total: number, fraction: number): number {
  const want = total * fraction;
  let seen = 0;
  for (let level = 0; level < 256; level += 1) {
    seen += histogram[level] ?? 0;
    if (seen >= want) return level;
  }
  return 255;
}

/**
 * The narrowest range worth stretching.
 *
 * Below this the picture is close to flat — a wall in the dark, fog, a lens
 * that has misted over — and pulling twelve levels of grey out to two hundred
 * and fifty-five does not reveal a face. It reveals sensor noise, at high
 * contrast, in patches the detector is quite willing to call a face.
 */
export const MIN_RANGE = 24;

/** Already using most of the range: leave it alone. */
export const WIDE_ENOUGH = 200;

/**
 * Stretch a picture's range, or hand back the one given.
 *
 * Returns the original object, not a copy, when nothing is worth doing, so
 * the common daylight case allocates nothing.
 */
export function stretch(image: RgbImage, exposure: Exposure): { image: RgbImage; applied: boolean } {
  const range = exposure.high - exposure.low;
  if (range >= WIDE_ENOUGH || range < MIN_RANGE) return { image, applied: false };

  // One lookup table, applied to all three channels alike. Per-channel
  // stretching is white balance, not exposure, and on an infrared frame —
  // where all three channels are the same grey — it turns noise into colour.
  const table = new Uint8Array(256);
  for (let level = 0; level < 256; level += 1) {
    const scaled = ((level - exposure.low) * 255) / range;
    table[level] = scaled < 0 ? 0 : scaled > 255 ? 255 : Math.round(scaled);
  }

  const data = new Uint8Array(image.width * image.height * 3);
  for (let at = 0; at < data.length; at += 1) {
    data[at] = table[image.data[at] ?? 0] ?? 0;
  }

  return { image: { data, width: image.width, height: image.height }, applied: true };
}

/** One line for the log, so a dark failure can be told from a burnt-out one. */
export function describe(exposure: Exposure, applied: boolean): string {
  const parts = [
    `mean ${Math.round(exposure.mean)}`,
    `range ${exposure.low}-${exposure.high}`,
  ];
  if (exposure.clipped > 0.02) parts.push(`${(exposure.clipped * 100).toFixed(0)}% burnt out`);
  parts.push(applied ? 'stretched' : 'left as it came');
  return parts.join(', ');
}
