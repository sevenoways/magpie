import { spawn } from 'node:child_process';
import type { BoundingBox, ObjectDetectionResult } from '@magpie/sdk';

/**
 * Turning a JPEG into something the detector can read, and reading a box out
 * of what it says.
 *
 * The camera says *what* and *when*; it does not say *where*. That last part
 * still has to be found here, because the face path crops the top of the
 * person's box and enlarges it — which is the only reason a face forty feet
 * down the drive is more than a smudge. Scale a whole 5120-wide frame to 640
 * instead and there is nothing left to recognise.
 */

/** What the detector is fed. Bigger finds smaller people and costs more; this
 *  matches what the live pipeline has always used, so the model sees what it
 *  has always seen. */
export const LOCATE_WIDTH = 640;
export const LOCATE_HEIGHT = 640;

/** A rectangle of the source frame, in source pixels. */
export interface Tile {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * How wide a frame has to be, relative to its height, before it is worth
 * slicing. Below this the letterbox wastes little and one pass is cheaper.
 */
const TILE_ASPECT = 1.4;

/** The most slices one frame may be cut into. Each costs a detector run. */
const MAX_TILES = 4;

/** The least two neighbouring slices must share, as a fraction of a slice. */
const MIN_OVERLAP = 0.15;

/**
 * How to cut a frame up so the detector can see the people in it.
 *
 * The whole reason this exists: a 5120x1920 frame letterboxed into 640x640
 * is scaled by one eighth, and the wide aspect spends most of the square on
 * grey padding. Somebody filling 300 pixels of the real frame arrives at the
 * model 37 pixels tall, and YOLO is unreliable below about forty and blind
 * below thirty. On 1 January 2027 three separate walks across the backyard
 * were each reported by the camera, searched across six good frames, and
 * produced `found no person above 0.5` — not because the frames were wrong
 * but because the person in them was too small to survive the scaling.
 *
 * Square-ish slices, because a square slice of a 1920-tall frame scales by a
 * third rather than an eighth, and because the padding then costs nothing.
 * Overlapping, because a person standing on a seam must be whole in at least
 * one slice; the merge keeps the better of the two sightings.
 *
 * A frame that is already near square gets a single full-frame tile, so
 * nothing changes for cameras that never had this problem.
 */
export function tilesFor(sourceWidth: number, sourceHeight: number): Tile[] {
  const whole: Tile = { x: 0, y: 0, width: sourceWidth, height: sourceHeight };
  if (sourceWidth <= 0 || sourceHeight <= 0) return [whole];

  const aspect = sourceWidth / sourceHeight;
  if (aspect < TILE_ASPECT) return [whole];

  // The fewest square slices that still overlap enough to catch somebody on
  // a seam. More slices means more overlap and more detector runs.
  const side = sourceHeight;
  for (let count = Math.ceil(aspect); count <= MAX_TILES; count += 1) {
    if (count < 2) continue;
    const stride = (sourceWidth - side) / (count - 1);
    const overlap = (side - stride) / side;
    if (overlap >= MIN_OVERLAP) {
      return Array.from({ length: count }, (_, i) => ({
        x: Math.round(i * stride),
        y: 0,
        width: side,
        height: side,
      }));
    }
  }

  // Too wide to cover at this height within the cap. Spread the cap evenly
  // and accept the thinner overlap: slices are still far better than one.
  const stride = (sourceWidth - side) / (MAX_TILES - 1);
  return Array.from({ length: MAX_TILES }, (_, i) => ({
    x: Math.round(i * stride),
    y: 0,
    width: side,
    height: side,
  }));
}

/**
 * Put a box found inside one slice back where it belongs in the frame.
 *
 * Two steps, and getting either wrong puts a crop on empty tarmac: undo the
 * slice's own letterbox, then shift by where the slice sat.
 */
export function unTile(
  box: BoundingBox,
  tile: Tile,
  sourceWidth: number,
  sourceHeight: number,
  width = LOCATE_WIDTH,
  height = LOCATE_HEIGHT,
): BoundingBox {
  const inTile = unletterbox(box, tile.width, tile.height, width, height);
  const x = (tile.x + inTile.x * tile.width) / sourceWidth;
  const y = (tile.y + inTile.y * tile.height) / sourceHeight;
  const w = (inTile.width * tile.width) / sourceWidth;
  const h = (inTile.height * tile.height) / sourceHeight;

  const left = Math.min(Math.max(x, 0), 1);
  const top = Math.min(Math.max(y, 0), 1);
  return {
    x: left,
    y: top,
    width: Math.min(w, 1 - left),
    height: Math.min(h, 1 - top),
  };
}

export function decodeArgs(width: number, height: number, tile?: Tile): string[] {
  // Cropped first where a slice was asked for, so the scale below works on
  // the slice rather than on the whole frame.
  const crop = tile ? `crop=${tile.width}:${tile.height}:${tile.x}:${tile.y},` : '';
  return [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'image2pipe', '-i', 'pipe:0',
    // Letterboxed rather than squashed: the detector was trained on people
    // the shape people are, and a 5120x1920 frame crushed into a square makes
    // everybody short and wide.
    '-vf', crop + `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
    '-pix_fmt', 'rgb24',
    '-f', 'rawvideo',
    'pipe:1',
  ];
}

/**
 * How the picture was fitted into the square, so a box found in the square
 * can be put back where it belongs in the original.
 */
export function letterbox(
  sourceWidth: number,
  sourceHeight: number,
  width = LOCATE_WIDTH,
  height = LOCATE_HEIGHT,
): { scale: number; padX: number; padY: number } {
  const scale = Math.min(width / sourceWidth, height / sourceHeight);
  return {
    scale,
    padX: (width - sourceWidth * scale) / 2,
    padY: (height - sourceHeight * scale) / 2,
  };
}

/**
 * Undo the letterbox, in normalised coordinates.
 *
 * The detector reports boxes against the padded square. Everything
 * downstream — zones, crops, the overlay — works in fractions of the real
 * frame, so the padding has to come back out or every box sits slightly too
 * high and slightly too narrow.
 */
export function unletterbox(
  box: BoundingBox,
  sourceWidth: number,
  sourceHeight: number,
  width = LOCATE_WIDTH,
  height = LOCATE_HEIGHT,
): BoundingBox {
  const { scale, padX, padY } = letterbox(sourceWidth, sourceHeight, width, height);
  const x = (box.x * width - padX) / (sourceWidth * scale);
  const y = (box.y * height - padY) / (sourceHeight * scale);
  const w = (box.width * width) / (sourceWidth * scale);
  const h = (box.height * height) / (sourceHeight * scale);

  // Clamped, because a person half out of frame produces a box that runs off
  // the edge and a negative crop is an ffmpeg error rather than a face.
  const left = Math.min(Math.max(x, 0), 1);
  const top = Math.min(Math.max(y, 0), 1);
  return {
    x: left,
    y: top,
    width: Math.min(w, 1 - left),
    height: Math.min(h, 1 - top),
  };
}

/**
 * The best match for a label.
 *
 * One box, not all of them. Kept for the callers that genuinely want a single
 * answer — {@link allFor} is what the face hunt uses, and the difference
 * between them cost a family their faces: three people walked up the drive
 * together on 1 January 2027, this returned the one the detector happened to
 * be surest about, and the other two were never looked at.
 */
export function bestFor(
  results: ObjectDetectionResult[],
  label: string,
  minScore: number,
): ObjectDetectionResult | undefined {
  let best: ObjectDetectionResult | undefined;
  for (const result of results) {
    if (result.label !== label) continue;
    if (result.score < minScore) continue;
    if (!best || result.score > best.score) best = result;
  }
  return best;
}

/**
 * Every match for a label, strongest first.
 *
 * A camera event names one kind of thing, not one thing: "person" on a drive
 * is as often a family as it is somebody alone. The face hunt needs all of
 * them, because the one the detector scores highest is chosen for being
 * clearly a person — big, unoccluded, side-on — which is uncorrelated with,
 * and sometimes the opposite of, having a face pointed at the lens.
 */
export function allFor(
  results: ObjectDetectionResult[],
  label: string,
  minScore: number,
): ObjectDetectionResult[] {
  return results
    .filter((result) => result.label === label && result.score >= minScore)
    .sort((a, b) => b.score - a.score);
}

/** How much two boxes must overlap to be taken for the same body. */
export const SAME_BODY_IOU = 0.4;

/** Intersection over union, the usual way of asking "is that the same box?". */
export function iou(a: BoundingBox, b: BoundingBox): number {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return 0;
  const overlap = (right - x) * (bottom - y);
  const union = a.width * a.height + b.width * b.height - overlap;
  return union > 0 ? overlap / union : 0;
}

/**
 * One box per body, out of sightings that may describe the same one twice.
 *
 * Slices overlap by design, so a person standing on a seam is found in both
 * and arrives here as two boxes of the same body. Until the face hunt looked
 * at more than one person this merge was free — keeping only the strongest
 * box per frame collapsed the duplicates by accident. Now that every person
 * is followed up, a duplicate is a whole wasted crop and recognition pass on
 * somebody already being looked at, so it has to be done on purpose.
 *
 * Greedy and strongest-first, the same shape as non-maximum suppression:
 * take the best remaining sighting, drop everything that overlaps it, repeat.
 */
export function mergeSightings<T extends { box: BoundingBox; score: number }>(
  sightings: readonly T[],
  minIou = SAME_BODY_IOU,
): T[] {
  const ranked = [...sightings].sort((a, b) => b.score - a.score);
  const kept: T[] = [];
  for (const sighting of ranked) {
    if (kept.some((already) => iou(already.box, sighting.box) >= minIou)) continue;
    kept.push(sighting);
  }
  return kept;
}

/** Decode a JPEG to the padded RGB square the detector wants. */
export function toRgb(opts: {
  ffmpegPath: string;
  jpeg: Buffer;
  width?: number;
  height?: number;
  timeoutMs?: number;
  tile?: Tile;
}): Promise<Buffer> {
  const width = opts.width ?? LOCATE_WIDTH;
  const height = opts.height ?? LOCATE_HEIGHT;

  return new Promise((resolve, reject) => {
    const child = spawn(opts.ffmpegPath, decodeArgs(width, height, opts.tile));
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
    }, opts.timeoutMs ?? 10_000);
    timer.unref?.();

    child.stdin.on('error', () => {});
    child.stdin.end(opts.jpeg);
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      errors += chunk.toString();
    });
    child.on('error', (err) => finish(err));
    child.on('close', () => {
      const data = Buffer.concat(chunks);
      const wanted = width * height * 3;
      if (data.length < wanted) {
        finish(new Error(errors.trim() || `decoded ${data.length} bytes, wanted ${wanted}`));
        return;
      }
      // Exactly one frame, even if the JPEG stream held more.
      finish(undefined, data.subarray(0, wanted));
    });
  });
}

/**
 * The size of a JPEG, read from its own header.
 *
 * Needed to undo the letterbox, and read here rather than asked of ffprobe
 * because spawning a second process per event to learn two numbers that are
 * already in the first twenty bytes is a poor trade.
 */
export function jpegSize(jpeg: Buffer): { width: number; height: number } | undefined {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return undefined;

  let at = 2;
  while (at + 9 < jpeg.length) {
    if (jpeg[at] !== 0xff) {
      at += 1;
      continue;
    }
    const marker = jpeg[at + 1]!;
    // Padding, and the markers that carry no length.
    if (marker === 0xff || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      at += 2;
      continue;
    }
    // Every SOFn except the four that are not frame headers at all.
    const isFrameHeader =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      return { height: jpeg.readUInt16BE(at + 5), width: jpeg.readUInt16BE(at + 7) };
    }
    const length = jpeg.readUInt16BE(at + 2);
    if (length < 2) return undefined;
    at += 2 + length;
  }
  return undefined;
}
