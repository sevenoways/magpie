import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { parseSegmentName } from '@magpie/pipeline';
import type { RgbImage } from './recogniser.js';

/**
 * Getting a face-sized picture out of the recording.
 *
 * Magpie's snapshots are the detection frame: 640 pixels wide, scaled down
 * from a camera that records at 5120. That is an eight-fold reduction, so a
 * person ten metres away is about 25 pixels tall in a snapshot and their face
 * is four or five pixels across. No face detector can work with that, and a
 * scan of 129 real snapshots found exactly nothing — correctly.
 *
 * The full-resolution frame is already on disk, in the segment that was
 * recording when the event happened. This finds it, seeks to the moment, and
 * cuts out the person, which turns four pixels of face into something like a
 * hundred.
 */

export interface SegmentHit {
  path: string;
  /** Seconds into the file. */
  offset: number;
}

/**
 * Pick the segment covering a moment, from filenames alone.
 *
 * Segments are named by the time they started, so the one covering an event is
 * the newest that began at or before it. Pure, so the choice can be tested
 * without writing files: picking the wrong segment yields a face from a
 * different minute, which is the kind of mistake that produces confident
 * nonsense rather than an error.
 */
export function chooseSegment(names: string[], atMs: number): { name: string; offset: number } | undefined {
  return pick(sortedStarts(names), atMs);
}

/** Segment names in time order, with the unparseable ones dropped. */
function sortedStarts(names: string[]): Array<{ name: string; startedAt: number }> {
  const starts: Array<{ name: string; startedAt: number }> = [];
  for (const name of names) {
    if (!name.endsWith('.mp4')) continue;
    const startedAt = parseSegmentName(name);
    if (startedAt !== null) starts.push({ name, startedAt });
  }
  starts.sort((a, b) => a.startedAt - b.startedAt);
  return starts;
}

function pick(
  starts: Array<{ name: string; startedAt: number }>,
  atMs: number,
): { name: string; offset: number } | undefined {
  const index = starts.findLastIndex((segment) => segment.startedAt <= atMs);
  if (index === -1) return undefined;
  const best = starts[index]!;
  const next = starts[index + 1];

  // A later segment must exist.
  //
  // The newest file is the one ffmpeg still has open, and an mp4 being written
  // has no moov atom, so it cannot be read at all — not slowly, not partially.
  // A later segment is the proof this one was closed, which is the same test
  // the recorder itself uses before announcing a segment.
  if (!next) return undefined;

  const offset = (atMs - best.startedAt) / 1000;
  // The moment must fall inside this segment's footage, not in a gap after it.
  // Segments run tens of seconds, so a long interval to the next one means
  // recording stopped in between; seeking past the end would silently hand
  // back the file's last frame, which is a different minute and possibly a
  // different person.
  const span = (next.startedAt - best.startedAt) / 1000;
  if (offset > Math.min(span, MAX_SEGMENT_SECONDS)) return undefined;
  return { name: best.name, offset };
}

/** Longest a segment is believed to be. The configured length is a request —
 *  ffmpeg can only cut on a keyframe — but a file spanning more than this
 *  means recording was interrupted rather than merely stretched. */
const MAX_SEGMENT_SECONDS = 15 * 60;

/**
 * The segment directory, read once and asked many times.
 *
 * `findSegment` reads the directory and parses every name on each call, which
 * is honest for one event and ruinous for a scan: this installation holds
 * about 34,000 segments per camera on a NAS, and the scan of 617 stored
 * events was therefore doing 617 directory reads over SMB and building and
 * sorting twenty million throwaway objects — while the same process was
 * recording two streams and running detection on a Raspberry Pi.
 *
 * The listing is a snapshot. That is correct for a scan over past events:
 * footage the recorder adds while it runs is newer than anything being
 * scanned, and footage retention removes is caught by the open failing.
 */
export class SegmentIndex {
  private constructor(
    private readonly dir: string,
    private readonly starts: Array<{ name: string; startedAt: number }>,
  ) {}

  static async read(recordingsDir: string, cameraId: string): Promise<SegmentIndex> {
    const dir = path.join(recordingsDir, cameraId);
    let names: string[] = [];
    try {
      names = await readdir(dir);
    } catch {
      // No directory is not an error here: the camera may never have
      // recorded. An index over nothing answers "no footage" to everything.
    }
    return new SegmentIndex(dir, sortedStarts(names));
  }

  get size(): number {
    return this.starts.length;
  }

  find(atMs: number): SegmentHit | undefined {
    const chosen = pick(this.starts, atMs);
    if (!chosen) return undefined;
    return { path: path.join(this.dir, chosen.name), offset: chosen.offset };
  }
}

/** Find the recorded segment covering a moment, if it is still on disk. */
export async function findSegment(
  recordingsDir: string,
  cameraId: string,
  atMs: number,
): Promise<SegmentHit | undefined> {
  const dir = path.join(recordingsDir, cameraId);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return undefined;
  }

  const chosen = chooseSegment(names, atMs);
  if (!chosen) return undefined;
  return { path: path.join(dir, chosen.name), offset: chosen.offset };
}

export interface Box {
  /** Normalised 0..1, as events carry them. */
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Widen a detection box before cropping.
 *
 * The box is drawn around a person, and a person's head is a small part at the
 * top of it. Cropping exactly gives a face at the very edge of the image,
 * where a detector trained on centred faces does poorly — and a box that
 * clipped the head gives no face at all.
 */
export function widen(box: Box, margin = 0.35): Box {
  const extraX = box.width * margin;
  const extraY = box.height * margin;
  const x = Math.max(0, box.x - extraX);
  const y = Math.max(0, box.y - extraY);
  return {
    x,
    y,
    width: Math.min(1 - x, box.width + extraX * 2),
    height: Math.min(1 - y, box.height + extraY * 2),
  };
}

/**
 * Cut one person out of one frame, at the recording's own resolution.
 *
 * The crop is expressed in fractions of the input, so ffmpeg does the
 * arithmetic against whatever the camera actually records and nothing here
 * needs to know the frame size. The result is scaled to a known width so its
 * height follows from the byte count.
 */
export function cropPerson(opts: {
  ffmpegPath: string;
  segment: string;
  offset: number;
  box: Box;
  width: number;
  timeoutMs?: number;
}): Promise<RgbImage> {
  const box = widen(opts.box);
  const crop = [
    `crop=iw*${box.width.toFixed(4)}:ih*${box.height.toFixed(4)}` +
      `:iw*${box.x.toFixed(4)}:ih*${box.y.toFixed(4)}`,
    // Enlarged at most twofold, never to order.
    //
    // A small face can be too small for the detector's smallest anchor while
    // still holding enough detail to be worth enlarging, so a modest upscale
    // genuinely helps. Scaling a 60-pixel-wide crop to 640 does not: it
    // invents five pixels for every real one, and the detector finds faces in
    // the smear — which is exactly how a patch of hedge arrived in the list
    // of people to name.
    `scale=min(${opts.width}\\,iw*2):-2`,
    // Padded back out to a known width, because the height of a raw frame is
    // worked out from its byte count and that needs the width to be certain.
    `pad=${opts.width}:ih:(ow-iw)/2:0`,
  ].join(',');

  return new Promise((resolve, reject) => {
    const child = spawn(opts.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      // Before -i, so ffmpeg seeks by keyframe rather than decoding from the
      // start of the file. A segment holds one keyframe at its beginning, so
      // this lands on that frame and decodes forward — which is why the
      // offset is also passed after -i.
      '-ss', Math.max(0, opts.offset).toFixed(2),
      '-i', opts.segment,
      '-frames:v', '1',
      '-vf', crop,
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ]);

    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 20_000);

    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => errors.push(c));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(Buffer.concat(errors).toString('utf8').trim() || `ffmpeg exited ${code}`));
        return;
      }
      const data = Buffer.concat(chunks);
      const height = data.length / (opts.width * 3);
      if (!Number.isInteger(height) || height < 1) {
        reject(new Error(`cropped ${data.length} bytes, which is not ${opts.width} pixels wide`));
        return;
      }
      resolve({ data, width: opts.width, height });
    });
  });
}

/**
 * The square of pixels to show for a face, in the image it was found in.
 *
 * Pure, because it is arithmetic with four ways to be wrong — a face near any
 * edge of the crop pushes the square off it, and a square that runs off the
 * image gives ffmpeg a negative offset and no picture at all. The face the
 * detector returns is a tight box around eyes, nose and mouth; a margin is
 * what adds the hair, ears and collar that a person is actually recognised by.
 */
export function faceViewBox(
  face: { x: number; y: number; width: number; height: number },
  image: { width: number; height: number },
  margin: number,
): { left: number; top: number; width: number; height: number } {
  // Never larger than the image itself, or the clamping below cannot place it.
  const side = Math.min(
    Math.round(Math.max(face.width, face.height) * (1 + margin)),
    image.width,
    image.height,
  );
  const centreX = face.x + face.width / 2;
  const centreY = face.y + face.height / 2;
  // Slide back inside rather than shrink: a face at the edge of the crop
  // should still be shown at the same size as one in the middle.
  const left = Math.max(0, Math.min(Math.round(centreX - side / 2), image.width - side));
  const top = Math.max(0, Math.min(Math.round(centreY - side / 2), image.height - side));
  return { left, top, width: side, height: side };
}
