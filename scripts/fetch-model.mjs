#!/usr/bin/env node
/**
 * Fetch an ONNX object-detection model into models/.
 *
 * There is deliberately no bundled default URL that "just works": the obvious
 * sources for a ready-made yolov8n.onnx are either gated behind a login or do
 * not publish ONNX exports at all, and a script that silently fetches a model
 * from a random mirror is not something to put in a security camera system.
 *
 * So: pass a URL you trust, or export one yourself in two commands. Both
 * routes are printed below.
 */
import { createWriteStream } from 'node:fs';
import { mkdir, stat, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODELS_DIR = path.join(ROOT, 'models');

const HELP = `
Magpie needs an ONNX object-detection model in models/.

Option 1 — export one yourself (recommended, and the only route that is
reproducible). Needs Python:

    pip install ultralytics
    yolo export model=yolov8n.pt format=onnx opset=12 imgsz=640

Then move the resulting yolov8n.onnx into:

    ${MODELS_DIR}

Option 2 — download from a URL you trust:

    node scripts/fetch-model.mjs <url> [filename]

Licensing, which genuinely matters here: Ultralytics YOLOv8 is AGPL-3.0, not a
permissive licence. That is fine for personal use at home, but it is
incompatible with shipping Magpie as a closed product. Permissively licensed
alternatives that export to ONNX and work with this decoder with little or no
change include YOLOX (Apache-2.0) and the MMDetection RTMDet models
(Apache-2.0). Set plugins["detect-onnx"].model in config.yaml to whichever you
choose.
`;

async function main() {
  const [url, nameArg] = process.argv.slice(2);

  if (!url || url === '--help' || url === '-h') {
    console.log(HELP.trim());
    // Not an error: being told how to proceed is the expected outcome of
    // running this with no arguments.
    process.exit(url ? 0 : 1);
  }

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

  const filename = nameArg ?? path.basename(parsed.pathname) || 'model.onnx';
  if (!filename.endsWith('.onnx')) {
    console.error(`expected a .onnx filename, got "${filename}"`);
    process.exit(1);
  }

  await mkdir(MODELS_DIR, { recursive: true });
  const target = path.join(MODELS_DIR, filename);
  const temp = `${target}.part`;

  console.log(`downloading ${url}`);
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'magpie-setup/0.1' },
  });
  if (!response.ok || !response.body) {
    console.error(`download failed: HTTP ${response.status} ${response.statusText}`);
    if (response.status === 401 || response.status === 403) {
      console.error('that host wants authentication. Use option 1 in --help instead.');
    }
    process.exit(1);
  }

  // Write to a .part file and rename on success, so an interrupted download
  // never leaves a truncated model that fails cryptically at load time.
  await pipeline(Readable.fromWeb(response.body), createWriteStream(temp));

  const { size } = await stat(temp);
  if (size < 1024) {
    await rm(temp, { force: true });
    console.error(`downloaded file is only ${size} bytes; that is not a model`);
    process.exit(1);
  }

  const { rename } = await import('node:fs/promises');
  await rename(temp, target);
  console.log(`saved ${target} (${(size / 1_048_576).toFixed(1)} MB)`);
  console.log('set plugins["detect-onnx"].model in config/config.yaml if the name differs');
}

main().catch((err) => {
  console.error('fetch-model failed:', err.message);
  process.exit(1);
});
