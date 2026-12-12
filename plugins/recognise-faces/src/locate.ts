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

export function decodeArgs(width: number, height: number): string[] {
  return [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'image2pipe', '-i', 'pipe:0',
    // Letterboxed rather than squashed: the detector was trained on people
    // the shape people are, and a 5120x1920 frame crushed into a square makes
    // everybody short and wide.
    '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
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
 * One box, not all of them: this opens a single event about a single person,
 * and the strongest detection is the one most likely to be the one the
 * camera was talking about.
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

/** Decode a JPEG to the padded RGB square the detector wants. */
export function toRgb(opts: {
  ffmpegPath: string;
  jpeg: Buffer;
  width?: number;
  height?: number;
  timeoutMs?: number;
}): Promise<Buffer> {
  const width = opts.width ?? LOCATE_WIDTH;
  const height = opts.height ?? LOCATE_HEIGHT;

  return new Promise((resolve, reject) => {
    const child = spawn(opts.ffmpegPath, decodeArgs(width, height));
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
