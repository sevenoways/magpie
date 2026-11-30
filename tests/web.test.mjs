/**
 * The web client's URL building.
 *
 * Small surface, but the one part of the Home Assistant add-on work that is
 * code rather than packaging — and it cannot be exercised by hand without a
 * running Supervisor, which is exactly the kind of thing this project has been
 * caught out by before. So it runs here instead.
 *
 * api.ts is TypeScript and imports React, so it is transpiled with esbuild
 * (already present as a Vite dependency), has its import lines dropped — the
 * hooks are only referenced inside functions these tests never call — and is
 * loaded with a stub `document`, the one browser global the URL helpers touch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transform } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Load api.ts as a module, with the document reporting `baseURI`. */
async function loadApi(baseURI) {
  const source = await readFile(path.join(ROOT, 'packages', 'web', 'src', 'api.ts'), 'utf8');
  const { code } = await transform(source, { loader: 'ts', format: 'esm' });
  // React is the only import, and dropping it keeps this loadable from a
  // temporary directory with no node_modules above it.
  const standalone = code
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('import '))
    .join('\n');
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-web-'));
  const file = path.join(dir, 'api.mjs');
  await writeFile(file, standalone, 'utf8');
  globalThis.document = { baseURI };
  // Cache-busted: several cases load the same file with a different document.
  return import(`${pathToFileURL(file).href}?base=${encodeURIComponent(baseURI)}`);
}

test('served from the root, API paths stay absolute', async () => {
  const { apiUrl, api } = await loadApi('http://nvr.local:8080/');
  assert.equal(apiUrl('/api/status'), 'http://nvr.local:8080/api/status');
  assert.equal(apiUrl('/ws'), 'http://nvr.local:8080/ws');
  assert.equal(api.eventClipUrl('abc'), 'http://nvr.local:8080/api/events/abc/clip.mp4');
});

test('under a Home Assistant ingress, the prefix is kept', async () => {
  const base = 'http://homeassistant.local:8123/api/hassio_ingress/Xy7tok3n/';
  const { apiUrl, api } = await loadApi(base);
  assert.equal(apiUrl('/api/status'), `${base}api/status`);
  assert.equal(apiUrl('/ws'), `${base}ws`);
  assert.equal(api.streamUrl('front_door', 4), `${base}api/cameras/front_door/stream.mjpeg?fps=4`);
});

test('a missing trailing slash does not climb out of the ingress path', async () => {
  // The UI has no client-side routes, so the document URL is always a
  // directory even when it is served without the slash. Resolving against it
  // naively would ask for /api/hassio_ingress/api/status, which is Home
  // Assistant's own namespace, not ours.
  const { apiUrl } = await loadApi('http://homeassistant.local:8123/api/hassio_ingress/Xy7tok3n');
  assert.equal(
    apiUrl('/api/status'),
    'http://homeassistant.local:8123/api/hassio_ingress/Xy7tok3n/api/status',
  );
});

test('query strings and extra leading slashes survive', async () => {
  const { apiUrl } = await loadApi('http://nvr.local:8080/');
  assert.equal(apiUrl('api/events?limit=5'), 'http://nvr.local:8080/api/events?limit=5');
  assert.equal(apiUrl('///api/status'), 'http://nvr.local:8080/api/status');
});
