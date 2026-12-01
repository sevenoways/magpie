#!/usr/bin/env node
/**
 * Assemble a Home Assistant local add-on folder.
 *
 * The Supervisor builds an add-on with the add-on's own folder as the Docker
 * build context, so a folder holding only config.yaml and a Dockerfile cannot
 * reach the source that sits beside it in this repository. That is the whole
 * reason this script exists: it produces one self-contained folder with
 * config.yaml at the top — where the Supervisor looks for it — and the
 * repository's shape underneath, which is what the Dockerfile and Magpie's own
 * root resolution expect.
 *
 * Copy the result into the `addons` share of your Home Assistant machine and
 * it appears under "Local add-ons" after a refresh.
 */
import { cp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'dist-addon', 'magpie');

/** Source, not build output: the image compiles it. Copying dist/ or
 *  node_modules/ in would ship whatever this machine happened to have, which
 *  for onnxruntime-node means binaries for the wrong platform entirely. */
const SOURCE = [
  'package.json',
  'package-lock.json',
  'tsconfig.base.json',
  'tsconfig.build.json',
  'packages',
  'plugins',
  'scripts',
];

/** Lifted to the top of the folder, because that is where the Supervisor and
 *  the Dockerfile's own COPY expect them. */
const ADDON = ['config.yaml', 'build.yaml', 'Dockerfile', 'DOCS.md', 'CHANGELOG.md'];

const SKIP = new Set(['node_modules', 'dist', '.turbo']);

async function main() {
  await rm(path.join(ROOT, 'dist-addon'), { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });

  for (const entry of SOURCE) {
    await cp(path.join(ROOT, entry), path.join(OUT, entry), {
      recursive: true,
      filter: (src) => !SKIP.has(path.basename(src)),
    });
  }

  // run.sh stays at addon/run.sh so that one Dockerfile works both here and
  // from the repository root, where `docker build -f addon/Dockerfile .` is
  // the way to produce the same image outside Home Assistant.
  await mkdir(path.join(OUT, 'addon'), { recursive: true });
  await cp(path.join(ROOT, 'addon', 'run.sh'), path.join(OUT, 'addon', 'run.sh'));

  for (const entry of ADDON) {
    const from = path.join(ROOT, 'addon', entry);
    await cp(from, path.join(OUT, entry)).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
      console.warn(`note: addon/${entry} is missing, skipped`);
    });
  }

  // The context is copied, not ignored, so give the build the same exclusions
  // the repository root has.
  await cp(path.join(ROOT, '.dockerignore'), path.join(OUT, '.dockerignore'));

  const { version } = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  await writeFile(
    path.join(OUT, 'BUILT.txt'),
    `Packed from magpie ${version} at ${new Date().toISOString()}\n` +
      'Copy this whole folder into the "addons" share of your Home Assistant\n' +
      'machine, then reload the add-on store and look under "Local add-ons".\n',
    'utf8',
  );

  console.log(`packed add-on into ${path.relative(ROOT, OUT)}`);
  console.log("copy it into the Home Assistant addons share, then reload the add-on store");
}

main().catch((err) => {
  console.error(`could not pack the add-on: ${err.message}`);
  process.exit(1);
});
