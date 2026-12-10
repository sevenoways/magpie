import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { parseSegmentName, redactSecrets } from '@magpie/pipeline';
import type { StreamSpec } from '@magpie/sdk';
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
 * The part of a person worth sending to a face detector.
 *
 * Cropping the whole person was costing most of the detector's input. A
 * standing adult's box is roughly one part wide to four parts tall, so the
 * crop came out 640x1414 — and YuNet takes a 640x640 square, which it fills by
 * scaling the longest side and padding the rest. Fifty-five per cent of what
 * the model looked at was grey padding, and the head, already the smallest
 * part of the picture, was scaled down with everything else. The log said it
 * plainly: pass after pass of `640x1414, 0 face(s)`.
 *
 * So this returns the head end of the box — the top `share` of it, and the
 * body's own width, which is used only to say where the middle is. Making
 * that region square is deliberately NOT done here. See `squareHeadFilter`.
 */
export function headBox(box: Box, opts: { share?: number } = {}): Box {
  const share = opts.share ?? 0.45;
  const height = Math.min(1, box.height * share);
  const y = Math.max(0, Math.min(box.y, 1 - height));
  return { x: box.x, y, width: box.width, height };
}

/**
 * The crop-and-scale filter chain for a head, square in real pixels.
 *
 * Squaring used to be done here in fractions of the frame, against an assumed
 * 16:9. The camera this was written for records 5120x1920, which is 8:3, and
 * the two differ by exactly 1.5 — so every crop came out 640x426 and the log
 * read `0 face(s)` for another two days. A frame's shape is not something to
 * assume: ffmpeg knows it, so the arithmetic belongs in the filter, where
 * `ih` is the real frame height and a side of `ih*k` is square by
 * construction on any camera.
 *
 * `ow`/`oh` are crop's own output dimensions, which is what lets the offsets
 * be written without repeating the side expression. Both are clamped so the
 * square cannot run off an edge: ffmpeg answers a negative offset with no
 * picture at all.
 */
export function squareHeadFilter(head: Box, width: number, margin: number): string {
  // The side, as a fraction of frame height, head plus margin on each side.
  const side = Math.min(1, head.height * (1 + 2 * margin));
  const centreX = head.x + head.width / 2;
  const centreY = head.y + head.height / 2;
  // Every comma inside an expression is escaped, because a filtergraph is
  // split on commas first and an expression's own comma would otherwise end
  // the filter mid-word. Verified against ffmpeg rather than assumed: the
  // unescaped form fails with "No such filter: 'iw):min(ih*0.3400'".
  const s = `min(ih*${side.toFixed(4)}\\,iw)`;
  return [
    `crop=${s}:${s}` +
      `:max(0\\,min(iw*${centreX.toFixed(4)}-ow/2\\,iw-ow))` +
      `:max(0\\,min(ih*${centreY.toFixed(4)}-oh/2\\,ih-oh))`,
    // Enlarged at most twofold, never to order.
    //
    // A small face can be too small for the detector's smallest anchor while
    // still holding enough detail to be worth enlarging, so a modest upscale
    // genuinely helps. Scaling a 60-pixel-wide crop to 640 does not: it
    // invents five pixels for every real one, and the detector finds faces in
    // the smear — which is exactly how a patch of hedge arrived in the list
    // of people to name.
    `scale=min(${width}\\,iw*2):-2`,
    // Padded back out to a known width, because the height of a raw frame is
    // worked out from its byte count and that needs the width to be certain.
    `pad=${width}:ih:(ow-iw)/2:0`,
  ].join(',');
}

/**
 * A crop, and the size of the frame it was cut out of.
 *
 * The frame size is the one number that tells a small face from a bad crop. A
 * face forty pixels across can mean the subject is far away, or it can mean
 * the picture came from a 640-wide substream when the camera records at 5120 —
 * and those two call for opposite fixes. It also caught the squaring being
 * done against an assumed 16:9 on a camera that is 8:3. Nothing downstream
 * needs it, so it rides along as an extra field and is only ever logged.
 */
export interface Crop extends RgbImage {
  source?: string;
}

/** The input size ffmpeg reported, from the stream line it prints at info level. */
function sourceSize(stderr: string): string | undefined {
  return /Stream #\d+:\d+.*?[,\s](\d{2,5}x\d{2,5})(?:[,\s]|$)/m.exec(stderr)?.[1];
}

/** Run one ffmpeg that writes a single raw frame to its stdout, and return it. */
function runCrop(opts: {
  ffmpegPath: string;
  args: string[];
  width: number;
  timeoutMs: number;
  what: string;
  /** Fed to ffmpeg's stdin, for an input of `pipe:0`. */
  input?: Buffer;
}): Promise<Crop> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.ffmpegPath, opts.args);
    if (opts.input) {
      // ffmpeg closes stdin as soon as it has the one frame it was asked
      // for, so the tail of a write can land on a closed pipe. That is the
      // normal ending here, not a failure: the exit code is what says
      // whether the crop worked.
      child.stdin.on('error', () => {});
      child.stdin.end(opts.input);
    }
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);

    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => errors.push(c));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (killed) {
        reject(new Error(`${opts.what} took longer than ${opts.timeoutMs}ms`));
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            // The tail only. At info level stderr also holds the input dump,
            // which is what the frame size is read out of above, and putting
            // all of it in an exception message buries the actual error.
            redactSecrets(
              Buffer.concat(errors)
                .toString('utf8')
                .trim()
                .split('\n')
                .slice(-4)
                .join('; '),
            ) || `ffmpeg exited ${code}`,
          ),
        );
        return;
      }
      const data = Buffer.concat(chunks);
      const height = data.length / (opts.width * 3);
      if (!Number.isInteger(height) || height < 1) {
        reject(new Error(`cropped ${data.length} bytes, which is not ${opts.width} pixels wide`));
        return;
      }
      resolve({
        data,
        width: opts.width,
        height,
        source: sourceSize(Buffer.concat(errors).toString('utf8')),
      });
    });
  });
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
  margin?: number;
}): Promise<Crop> {
  return runCrop({
    ffmpegPath: opts.ffmpegPath,
    width: opts.width,
    timeoutMs: opts.timeoutMs ?? 20_000,
    what: 'reading the segment',
    args: [
      '-hide_banner', '-loglevel', 'info', '-nostdin',
      // Before -i, so ffmpeg seeks by keyframe rather than decoding from the
      // start of the file. A segment holds one keyframe at its beginning, so
      // this lands on that frame and decodes forward — which is why the
      // offset is also passed after -i.
      '-ss', Math.max(0, opts.offset).toFixed(2),
      '-i', opts.segment,
      '-frames:v', '1',
      '-vf', squareHeadFilter(opts.box, opts.width, opts.margin ?? 0.35),
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ],
  });
}

/**
 * Which of a camera's streams holds the picture worth looking at.
 *
 * The one marked for recording, because that is the convention for "the
 * full-resolution one". Failing that, anything not marked for detection — the
 * detect stream is the small one by definition, and looking for a face in it
 * is the thing this whole path exists to stop doing. Pure, because picking
 * the wrong stream here gives you exactly the four-pixel face you were trying
 * to get away from, and does it silently.
 */
export function pickFullStream(streams: StreamSpec[]): StreamSpec | undefined {
  return (
    streams.find((stream) => stream.record) ??
    streams.find((stream) => !stream.detect) ??
    streams[0]
  );
}

/**
 * How much wider than the detection box to cut, when the frame is taken live.
 *
 * A live grab happens a second or two after the detection that triggered it,
 * once an RTSP connect and a wait for the first keyframe are done, and the
 * person has moved in that time — so the box the detector gave is only
 * approximately where they now are. The margin buys back that drift, and
 * trades a slightly smaller face for not cutting the head off entirely.
 *
 * It was 0.6 while the crop was secretly 1.5 times wider than it was tall,
 * which made the area more than three times what it should have been. With
 * the square honest, the same 0.6 would still hand the detector a frame 2.2
 * times the head band — most of the person — and the face back down into the
 * blur. The same 0.35 the recording path uses is enough for a second of
 * walking and leaves the head a usable share of the picture.
 */
export const LIVE_MARGIN = 0.35;

/**
 * Cut one person out of a frame taken from the camera, right now.
 *
 * This is the point of the exercise. Detection runs on a 640-wide substream,
 * where a person ten metres away has a face four or five pixels across and no
 * detector can do anything with them. The camera is recording the same scene
 * at 5120 wide at the same moment, so the fix is to go and ask it for one
 * frame rather than to go looking for that frame on disk afterwards.
 *
 * Nothing is written down: the frame arrives on a pipe, is cropped by ffmpeg
 * and handed back as pixels. No segment, no archive, and no dependence on
 * footage being kept at all — which matters when the recorder it used to read
 * from is a NAS, or is switched off because the camera's own NVR already has
 * the recording.
 *
 * No `-timeout` is passed to ffmpeg deliberately. That option was renamed
 * between versions (`-stimeout` on older builds), the running binary is probed
 * for it elsewhere in the pipeline, and guessing wrong is a hard failure on
 * every camera. The SIGKILL timer above is the backstop instead, which bounds
 * a hung connect whatever the binary calls the flag.
 */
export function cropFromStream(opts: {
  ffmpegPath: string;
  url: string;
  box: Box;
  width: number;
  transport?: 'tcp' | 'udp';
  timeoutMs?: number;
  margin?: number;
}): Promise<Crop> {
  const isRtsp = opts.url.startsWith('rtsp');
  return runCrop({
    ffmpegPath: opts.ffmpegPath,
    width: opts.width,
    timeoutMs: opts.timeoutMs ?? 15_000,
    what: 'grabbing a frame from the camera',
    args: [
      '-hide_banner', '-loglevel', 'info', '-nostdin',
      // TCP for the same reason the rest of the pipeline uses it: slower to
      // establish, far better behaved when packets go missing.
      ...(isRtsp ? ['-rtsp_transport', opts.transport ?? 'tcp'] : []),
      '-i', opts.url,
      '-frames:v', '1',
      '-vf', squareHeadFilter(opts.box, opts.width, opts.margin ?? LIVE_MARGIN),
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ],
  });
}

/**
 * The whole frame, unchanged except for its size.
 *
 * Only for debugging. When a crop comes back geometrically correct and holds
 * no face, the next question is whether the frame it was cut from is the
 * frame the detector was looking at — the detect path forces 640x360 while
 * this camera's main stream reports 5120x1920, and a crop at the right
 * fraction of the wrong field of view lands somewhere else entirely. Two
 * pictures side by side answer that; arithmetic has not.
 */
export function wholeFromStream(opts: {
  ffmpegPath: string;
  url: string;
  width: number;
  transport?: 'tcp' | 'udp';
  timeoutMs?: number;
}): Promise<Crop> {
  const isRtsp = opts.url.startsWith('rtsp');
  return runCrop({
    ffmpegPath: opts.ffmpegPath,
    width: opts.width,
    timeoutMs: opts.timeoutMs ?? 15_000,
    what: 'grabbing a whole frame from the camera',
    args: [
      '-hide_banner', '-loglevel', 'info', '-nostdin',
      ...(isRtsp ? ['-rtsp_transport', opts.transport ?? 'tcp'] : []),
      '-i', opts.url,
      '-frames:v', '1',
      '-vf', `scale=${opts.width}:-2`,
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ],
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

/**
 * Cut a head out of a frame that is already in hand.
 *
 * The same square-in-real-pixels arithmetic as the live grab, run against a
 * JPEG held in memory instead of against an RTSP connection that has to be
 * made first. ffmpeg still does the geometry, so a warm frame and a fetched
 * one are cropped identically and only their timing differs — which is the
 * whole point, and also what makes the two comparable when something looks
 * wrong.
 */
export function cropFromJpeg(opts: {
  ffmpegPath: string;
  jpeg: Buffer;
  box: Box;
  width: number;
  timeoutMs?: number;
  margin?: number;
}): Promise<Crop> {
  return runCrop({
    ffmpegPath: opts.ffmpegPath,
    width: opts.width,
    timeoutMs: opts.timeoutMs ?? 10_000,
    what: 'cropping a held frame',
    input: opts.jpeg,
    // No -nostdin: the frame arrives that way.
    args: [
      '-hide_banner', '-loglevel', 'info',
      '-f', 'image2pipe', '-i', 'pipe:0',
      '-frames:v', '1',
      '-vf', squareHeadFilter(opts.box, opts.width, opts.margin ?? LIVE_MARGIN),
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ],
  });
}

/** A held frame whole, for the same debugging reasons as `wholeFromStream`. */
export function wholeFromJpeg(opts: {
  ffmpegPath: string;
  jpeg: Buffer;
  width: number;
  timeoutMs?: number;
}): Promise<Crop> {
  return runCrop({
    ffmpegPath: opts.ffmpegPath,
    width: opts.width,
    timeoutMs: opts.timeoutMs ?? 10_000,
    what: 'reading a held frame',
    input: opts.jpeg,
    args: [
      '-hide_banner', '-loglevel', 'info',
      '-f', 'image2pipe', '-i', 'pipe:0',
      '-frames:v', '1',
      '-vf', `scale=${opts.width}:-2`,
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ],
  });
}
