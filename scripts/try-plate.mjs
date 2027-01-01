// Read a plate out of a picture, for checking the models by hand.
//   node scripts/try-plate.mjs <image.jpg> [--ocr-only]
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import ort from 'onnxruntime-node';
import { decodePlate, OCR_WIDTH, OCR_HEIGHT } from '../plugins/recognise-faces/dist/plates.js';
import { PlateReader } from '../plugins/recognise-faces/dist/plateReader.js';

const file = process.argv[2];
const ocrOnly = process.argv.includes('--ocr-only');
const jpeg = await readFile(file);

function run(args) {
  return new Promise((res, rej) => {
    const c = spawn('ffmpeg', args);
    const out = [];
    c.stdout.on('data', (d) => out.push(d));
    c.on('close', (code) => (code ? rej(new Error('ffmpeg ' + code)) : res(Buffer.concat(out))));
    c.stdin.end(jpeg);
  });
}

if (ocrOnly) {
  const grey = await run(['-hide_banner','-loglevel','error','-f','image2pipe','-i','pipe:0',
    '-vf', `scale=${OCR_WIDTH}:${OCR_HEIGHT}`, '-pix_fmt','gray','-f','rawvideo','pipe:1']);
  const s = await ort.InferenceSession.create('models/plate_ocr_european.onnx', { logSeverityLevel: 3 });
  const out = await s.run({ input: new ort.Tensor('uint8', new Uint8Array(grey), [1, OCR_HEIGHT, OCR_WIDTH, 1]) });
  const r = decodePlate(out.concatenate.data);
  console.log(`OCR only -> "${r.text}"  worst character ${r.confidence.toFixed(2)}`);
} else {
  const dims = await run(['-hide_banner','-loglevel','error','-f','image2pipe','-i','pipe:0','-f','rawvideo','-pix_fmt','rgb24','pipe:1']);
  const reader = new PlateReader({ modelsDir: 'models', ffmpegPath: 'ffmpeg' });
  await reader.load(ort);
  const probe = await import('node:child_process');
  const meta = probe.execSync(`ffprobe -v error -select_streams v -show_entries stream=width,height -of csv=p=0 "${file}"`).toString().trim().split(',');
  const source = { width: Number(meta[0]), height: Number(meta[1]) };
  const got = await reader.read(jpeg, source, undefined, ort);
  console.log(got ? `full pass -> "${got.text}"  worst ${got.confidence.toFixed(2)}  detector ${got.found.toFixed(2)}` : 'full pass -> no plate found');
}
