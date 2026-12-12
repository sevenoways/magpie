import { spawn } from 'node:child_process';
import path from 'node:path';
import { redactSecrets } from '@magpie/pipeline';
import type { StreamSpec } from '@magpie/sdk';
import type { RgbImage } from './recogniser.js';

/**
 * Getting a face-sized picture out of a live frame.
 *
 * Magpie's own detection runs on the camera's sub stream: 640 pixels wide,
 * scaled down from a camera that sends 5120. That is an eight-fold reduction,
 * so a person ten metres away is about 25 pixels tall and their face is four
 * or five pixels across. No face detector can work with that.
 *
 * So a face is cut from the main stream instead, at the moment of the event,
 * which turns four pixels of face into something like a hundred.
 */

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
