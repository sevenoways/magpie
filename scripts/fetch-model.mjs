#!/usr/bin/env node
/**
 * Fetch an ONNX object-detection model into models/.
 *
 * Ultralytics publishes yolov8n as PyTorch weights, not ONNX, so there is no
 * official URL to point at. The export route needs Python and pulls in torch,
 * which is a large install and currently has no wheels for the newest Python.
 * So this offers a known mirror, pinned by SHA-256.
 *
 * The checksum is the point. A mirror can be replaced at any time, and a model
 * is code that runs in a process watching your house, so this verifies the
 * bytes before putting them anywhere Magpie will load them: download to a
 * temporary file, hash it, and only then move it into models/. A mismatch
 * leaves models/ untouched and says so.
 */
import { createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, stat, rm, rename, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODELS_DIR = path.join(ROOT, 'models');

/**
 * Known models, pinned.
 *
 * `sha256` is the whole value of this table: it is what makes a third-party
 * mirror safe to use. It was taken from the repository's own published file
 * listing and confirmed against the bytes actually served.
 */
const KNOWN = {
  yolov8n: {
    file: 'yolov8n.onnx',
    url: 'https://huggingface.co/Kalray/yolov8/resolve/main/yolov8n.onnx',
    sha256: '65158dad735be799c2466fa15e260c09558080bd530b42a8d0c3d1b419afd8b5',
    bytes: 12_834_838,
    licence: 'AGPL-3.0 (inherited from Ultralytics YOLOv8)',
    note: '80 COCO classes, 640x640 input, ~11ms per frame on a mid-range GPU.',
  },
  // Face recognition needs two models: one to find faces, one to turn a face
  // into numbers that can be compared. Both are small, both run on a CPU, and
  // both come from OpenCV's model zoo under permissive licences — which
  // matters here more than usual, because the alternative is shipping
  // something AGPL into a camera system people run at home.
  yunet: {
    file: 'face_detection_yunet.onnx',
    url: 'https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx',
    sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
    bytes: 232_589,
    licence: 'MIT (OpenCV Zoo)',
    note: 'Finds faces and five landmarks each. 232 kB, fast enough on a Pi.',
  },
  sface: {
    file: 'face_recognition_sface.onnx',
    url: 'https://github.com/opencv/opencv_zoo/raw/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx',
    sha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79',
    bytes: 38_696_353,
    licence: 'Apache-2.0 (OpenCV Zoo)',
    note: 'Turns a 112x112 face into 128 numbers. Two faces are the same person when those numbers point the same way.',
  },
  // Licence plates need two models as well, on the same split as faces: one
  // to find the plate, one to read it. Both MIT, both small, both CPU.
  //
  // The detector is run on the vehicle's box rather than the whole frame.
  // A plate is about 100 pixels wide in a 5120-wide panorama, and letterboxing
  // that whole frame into 512x512 leaves the plate eight pixels across — the
  // same arithmetic that made the person detector miss anybody not close, and
  // the same answer: look at a smaller piece of the picture.
  'plate-detector': {
    file: 'plate_detection_yolov9t.onnx',
    url: 'https://github.com/ankandrew/open-image-models/releases/download/assets/yolo-v9-t-512-license-plates-end2end.onnx',
    sha256: '746fdd358ec110418775d7c9d8d07910d48b1a21471f92bf4421f6510d6daade',
    bytes: 7_799_480,
    licence: 'MIT (ankandrew/open-image-models)',
    note: 'Finds plates. 512x512 NCHW float, NMS baked in, output [N,7] as [_, x0, y0, x1, y1, class, score].',
  },
  'plate-ocr': {
    file: 'plate_ocr_european.onnx',
    url: 'https://github.com/ankandrew/cnn-ocr-lp/releases/download/arg-plates/european_mobile_vit_v2_ocr.onnx',
    sha256: '5f388f57ddec318d38d17e420d292f5a049595bec93f111838903f6617f6943f',
    bytes: 4_985_005,
    licence: 'MIT (ankandrew/cnn-ocr-lp, weights for ankandrew/fast-plate-ocr)',
    note: 'Reads a plate. 140x70 greyscale uint8 NHWC — the scaling is inside the model — and returns 9 slots of 37 characters.',
  },
};

const HELP = `
Magpie needs an ONNX object-detection model in models/.

Download the pinned yolov8n (verified against a known SHA-256):

    npm run model:fetch -- --yolov8n

Or export one yourself, which is the only fully reproducible route. Needs
Python and installs torch, which is a large download:

    pip install ultralytics
    yolo export model=yolov8n.pt format=onnx opset=12 imgsz=640

Then move yolov8n.onnx into:

    ${MODELS_DIR}

Or fetch from any URL you trust, ideally with a checksum to check it against:

    node scripts/fetch-model.mjs <url> [filename] [--sha256=<hex>]

Licensing, which genuinely matters here: Ultralytics YOLOv8 is AGPL-3.0, not a
permissive licence. Fine for your own cameras at home. Incompatible with
shipping Magpie inside a closed product — in that case use YOLOX or RTMDet,
both Apache-2.0, and see docs/roadmap.md for what their decoders need.
`;

function parseArgs(argv) {
  const out = { positional: [], sha256: undefined, known: undefined };
  for (const arg of argv) {
    if (arg.startsWith('--sha256=')) out.sha256 = arg.slice('--sha256='.length).toLowerCase();
    else if (arg.startsWith('--') && KNOWN[arg.slice(2)]) out.known = arg.slice(2);
    else if (arg === '--help' || arg === '-h') out.help = true;
    else out.positional.push(arg);
  }
  return out;
}

async function sha256File(file) {
  const hash = createHash('sha256');
  // Hash from disk rather than from the stream, so what is verified is exactly
  // what was written, not what we believe was written.
  hash.update(await readFile(file));
  return hash.digest('hex');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help || (!args.known && !args.positional.length)) {
    console.log(HELP.trim());
    process.exit(args.help ? 0 : 1);
  }

  const spec = args.known ? KNOWN[args.known] : undefined;
  const url = spec ? spec.url : args.positional[0];
  const expected = spec ? spec.sha256 : args.sha256;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    console.error(`not a valid URL: ${url}`);
    process.exit(1);
  }
  if (parsed.protocol !== 'https:') {
    console.error('refusing to download a model over anything but https');
    process.exit(1);
  }

  const filename = spec ? spec.file : (args.positional[1] ?? path.basename(parsed.pathname));
  if (!filename || !filename.endsWith('.onnx')) {
    console.error(`expected a .onnx filename, got "${filename}"`);
    process.exit(1);
  }

  await mkdir(MODELS_DIR, { recursive: true });
  const target = path.join(MODELS_DIR, filename);
  const temp = `${target}.part`;

  if (spec) {
    console.log(`${args.known}: ${spec.note}`);
    console.log(`licence: ${spec.licence}`);
  }
  console.log(`downloading ${url}`);

  const response = await fetch(url, {
    redirect: 'follow',
    // A generic agent on purpose: nothing about this machine or its owner
    // needs to reach the mirror.
    headers: { 'user-agent': 'magpie-setup/0.1' },
  });
  if (!response.ok || !response.body) {
    console.error(`download failed: HTTP ${response.status} ${response.statusText}`);
    if (response.status === 401 || response.status === 403) {
      console.error('that host wants authentication. Use the export route in --help instead.');
    }
    process.exit(1);
  }

  // Write to a .part file and move it into place only once it has been
  // checked, so a truncated or wrong download never becomes the live model.
  await pipeline(Readable.fromWeb(response.body), createWriteStream(temp));

  const { size } = await stat(temp);
  if (size < 1024) {
    await rm(temp, { force: true });
    console.error(`downloaded file is only ${size} bytes; that is not a model`);
    process.exit(1);
  }

  if (expected) {
    const actual = await sha256File(temp);
    if (actual !== expected) {
      await rm(temp, { force: true });
      console.error('CHECKSUM MISMATCH — the file has been discarded.');
      console.error(`  expected ${expected}`);
      console.error(`  received ${actual}`);
      console.error('The mirror may have changed its file. Do not use it without checking why.');
      process.exit(1);
    }
    console.log(`sha256 ok: ${actual}`);
  } else {
    console.log(`sha256: ${await sha256File(temp)}`);
    console.log('no checksum was given to verify against; pass --sha256=<hex> to check it.');
  }

  if (spec && size !== spec.bytes) {
    // The hash already matched, so this can only mean the table is stale.
    console.log(`note: expected ${spec.bytes} bytes but got ${size}`);
  }

  await rename(temp, target);
  console.log(`saved ${target} (${(size / 1_048_576).toFixed(1)} MB)`);
  console.log('restart Magpie; it looks here by default.');
}

main().catch(async (err) => {
  console.error('fetch-model failed:', err.message);
  process.exit(1);
});
