// Replay the real face pipeline over saved event snapshots, to find out where
// the face is lost. Mirrors index.ts: locate the person on the frame (tiled,
// because the front camera is too wide to squeeze into one square), apply the
// distance gate, crop the head, then run both face models over the crop.
//
//   node scripts/try-face.mjs <dir-of-jpegs>
import { readFile, readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import ort from 'onnxruntime-node';
import { tilesFor, unTile, unletterbox as unletterboxBox, allFor, mergeSightings, jpegSize, LOCATE_WIDTH }
  from '../plugins/recognise-faces/dist/locate.js';
import { headBox } from '../plugins/recognise-faces/dist/frames.js';
import { cropFromJpeg } from '../plugins/recognise-faces/dist/frames.js';
import { FaceRecogniser } from '../plugins/recognise-faces/dist/recogniser.js';
import { letterbox, decodeYolo, nonMaxSuppression } from '../plugins/detect-onnx/dist/yolo.js';
import { zoneVerdict } from '../plugins/recognise-faces/dist/zones.js';

const MIN_PERSON_FRACTION = 0.04;   // the old gate, for comparison
const MIN_HEAD_PIXELS = 320;        // index.ts MIN_HEAD_PIXELS
const LIVE_MARGIN = 0.35;           // frames.ts LIVE_MARGIN
const HEAD_SHARE = 0.45;            // frames.ts headBox default
const LOCATE_SUBJECTS = 4;          // index.ts LOCATE_SUBJECTS
const LOCATE_SCORE = Number(process.env.LOCATE_SCORE ?? 0.5);
const CROP_WIDTH = 640;             // index.ts:194
const MIN_FACE_FRACTION = 0.12;     // index.ts:205
const COCO = ['person'];

const dir = process.argv[2];
// The camera's real zones, so the gate under test is the one actually running.
const zonesFile = process.argv[3];
const ZONES = zonesFile ? JSON.parse(await readFile(zonesFile, 'utf8')) : {};
const ffmpegPath = 'ffmpeg';

function rawRgb(jpeg, tile) {
  // One tile of the frame as rgb24, the way toRgb does it for the detector.
  const filters = [];
  if (tile) filters.push(`crop=${tile.width}:${tile.height}:${tile.x}:${tile.y}`);
  const args = ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-i', 'pipe:0'];
  if (filters.length) args.push('-vf', filters.join(','));
  args.push('-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1');
  return new Promise((res, rej) => {
    const c = spawn(ffmpegPath, args);
    const out = [];
    c.stdout.on('data', (d) => out.push(d));
    c.on('close', (code) => (code ? rej(new Error('ffmpeg ' + code)) : res(Buffer.concat(out))));
    c.stdin.on('error', () => {});
    c.stdin.end(jpeg);
  });
}

const yolo = await ort.InferenceSession.create('models/yolov8n.onnx', { logSeverityLevel: 3 });
const faces = new FaceRecogniser({ modelsDir: 'models' });
await faces.load(ort);

async function locate(jpeg) {
  const size = jpegSize(jpeg);
  if (!size) return undefined;
  const tiles = tilesFor(size.width, size.height);
  const sightings = [];
  for (const tile of tiles) {
    const whole = tiles.length === 1;
    const src = whole ? { w: size.width, h: size.height } : { w: tile.width, h: tile.height };
    const rgb = await rawRgb(jpeg, whole ? undefined : tile);
    const lb = letterbox(rgb, src.w, src.h, LOCATE_WIDTH);
    const out = await yolo.run({
      [yolo.inputNames[0]]: new ort.Tensor('float32', lb.data, [1, 3, LOCATE_WIDTH, LOCATE_WIDTH]),
    });
    const key = yolo.outputNames[0];
    const raw = out[key];
    let results = decodeYolo({
      output: raw.data, dims: raw.dims, letterbox: lb,
      inputSize: LOCATE_WIDTH, minScore: LOCATE_SCORE, labels: COCO,
    });
    results = nonMaxSuppression(results);
    for (const hit of allFor(results, 'person', LOCATE_SCORE)) {
      const box = whole
        ? unletterboxBox(hit.box, size.width, size.height)
        : unTile(hit.box, tile, size.width, size.height);
      sightings.push({ box, score: hit.score });
    }
  }
  const people = mergeSightings(sightings).slice(0, LOCATE_SUBJECTS);
  return people.length ? { people, size, tiles: tiles.length } : undefined;
}

const files = (await readdir(dir)).filter((f) => f.endsWith('.jpg')).sort();
const rows = [];
for (const file of files) {
  const jpeg = await readFile(path.join(dir, file));
  const cameraId = file.split('_').slice(1, -1).join('_');
  let placed;
  try {
    placed = await locate(jpeg);
  } catch (err) {
    rows.push({ file, who: '-', outcome: 'error: ' + err.message, faces: 0 });
    continue;
  }
  if (!placed) {
    rows.push({ file, who: '-', outcome: 'no person found on the frame', faces: 0 });
    continue;
  }
  placed.people.forEach((person, i) => (person.who = `#${i + 1} of ${placed.people.length}`));
  for (const person of placed.people) {
    const row = {
      file, who: person.who, outcome: '', faces: 0,
      personPct: +(person.box.width * 100).toFixed(1),
      score: +person.score.toFixed(2),
    };
    try {
      const head = headBox(person.box);
      // The same arithmetic squareHeadFilter does, in real pixels.
      const headPx = Math.round(Math.min(1, head.height * (1 + 2 * LIVE_MARGIN)) * placed.size.height);
      row.headPx = headPx;
      if (headPx < MIN_HEAD_PIXELS) {
        row.outcome = `too far (head ${headPx}px < ${MIN_HEAD_PIXELS}px)`;
        rows.push(row); continue;
      }
      const verdict = zoneVerdict(person.box, ZONES[cameraId] ?? [], 'person');
      if (!verdict.allowed) {
        row.outcome = `zone rejected: ${verdict.why ?? 'outside every zone'}`;
        rows.push(row); continue;
      }
      const image = await cropFromJpeg({ ffmpegPath, jpeg, box: head, width: CROP_WIDTH });
      const pass = await faces.recognise(image, ort);
      row.faces = pass.faces.length;
      row.light = pass.light;
      if (!pass.faces.length) { row.outcome = 'person cropped, no face in the crop'; }
      else {
        const floor = image.width * MIN_FACE_FRACTION;
        const kept = pass.faces.filter((f) => f.width >= floor);
        const biggest = pass.faces.reduce((a, b) => (b.width > a.width ? b : a));
        row.px = Math.round(biggest.width);
        if (!kept.length) row.outcome = `face too small (${row.px}px < ${Math.round(floor)}px)`;
        else {
          const f = kept.reduce((a, b) => (b.width > a.width ? b : a));
          row.outcome = `FACE ${Math.round(f.width)}px aligned=${f.aligned}`;
        }
      }
    } catch (err) { row.outcome = 'error: ' + err.message; }
    rows.push(row);
  }
}

for (const r of rows) {
  console.log(
    `${r.file.padEnd(34)} ${String(r.who).padEnd(7)} ` +
    `person ${String(r.personPct ?? '-').padStart(5)}%  head ${String(r.headPx ?? '-').padStart(4)}px  ` +
    `det ${String(r.score ?? '-').padStart(4)}  faces ${r.faces}  ${r.outcome}` +
    (r.light ? `  [${r.light}]` : ''),
  );
}
const n = rows.length;
console.log(`\n--- ${n} people across ${new Set(rows.map((r) => r.file)).size} frames ---`);
console.log(`no person located : ${rows.filter((r) => r.outcome.startsWith('no person')).length}`);
console.log(`too far           : ${rows.filter((r) => r.outcome.startsWith('too far')).length}`);
console.log(`zone rejected     : ${rows.filter((r) => r.outcome.startsWith('zone rejected')).length}`);
console.log(`no face in crop   : ${rows.filter((r) => r.outcome.startsWith('person cropped')).length}`);
console.log(`face too small    : ${rows.filter((r) => r.outcome.startsWith('face too small')).length}`);
console.log(`face USABLE       : ${rows.filter((r) => r.outcome.startsWith('FACE')).length}`);
console.log(`errors            : ${rows.filter((r) => r.outcome.startsWith('error')).length}`);
