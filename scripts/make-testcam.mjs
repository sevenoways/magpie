#!/usr/bin/env node
/**
 * Generate a synthetic camera source at data/testcam.mp4.
 *
 * Lets the whole pipeline — ingest, motion, recording, segments, the web UI —
 * be exercised with no camera on the network. The default config ships
 * pointing at this file, so this is usually the first thing to run.
 */
import { spawn } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = path.join(ROOT, 'data', 'testcam.mp4');
const SECONDS = Number(process.argv[2] ?? 30);

await mkdir(path.dirname(OUTPUT), { recursive: true });

// testsrc has a moving bar and a counter, so the motion detector has genuine
// frame-to-frame change to find. 1280x720 at 15fps matches what a cheap real
// camera actually produces, which makes the test representative.
const args = [
  '-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'lavfi', '-i', `testsrc=size=1280x720:rate=15`,
  '-t', String(SECONDS),
  '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
  // A keyframe every second, so segment boundaries and clip cuts land cleanly.
  '-g', '15',
  OUTPUT,
];

const ffmpegPath = process.env.MAGPIE_FFMPEG ?? 'ffmpeg';
console.log(`generating ${SECONDS}s test source at ${OUTPUT}`);

const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'inherit', 'inherit'] });

child.on('error', (err) => {
  console.error(`could not run ffmpeg: ${err.message}`);
  console.error('Install ffmpeg, or set MAGPIE_FFMPEG to its full path.');
  process.exit(1);
});

child.on('close', async (code) => {
  if (code !== 0) {
    console.error(`ffmpeg exited ${code}`);
    process.exit(1);
  }
  const { size } = await stat(OUTPUT);
  console.log(`wrote ${(size / 1024).toFixed(0)} KB`);
  console.log('the shipped config already points at this file; run: npm run dev');
});
