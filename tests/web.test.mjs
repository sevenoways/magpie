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

/** Load a plain TypeScript module from the web package (no React imports). */
async function loadWebModule(relative) {
  const source = await readFile(path.join(ROOT, 'packages', 'web', 'src', relative), 'utf8');
  const { code } = await transform(source, { loader: 'ts', format: 'esm' });
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-mod-'));
  const file = path.join(dir, 'mod.mjs');
  await writeFile(file, code, 'utf8');
  return import(pathToFileURL(file).href);
}

test('the MJPEG parser cuts frames at exactly the declared length', async () => {
  const { createMjpegParser } = await loadWebModule('mjpeg.ts');
  const parser = createMjpegParser('magpieframe');

  // Two frames, with bytes that look like a boundary inside the second one —
  // a JPEG is arbitrary binary and will eventually contain anything.
  const first = new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
  const second = new Uint8Array([0xff, 0xd8, ...new TextEncoder().encode('--magpieframe'), 0xff, 0xd9]);
  const stream = concat([part(first), part(second)]);

  const frames = parser.push(stream);
  assert.equal(frames.length, 2);
  assert.deepEqual([...frames[0]], [...first], 'first frame is byte-exact');
  assert.deepEqual([...frames[1]], [...second], 'a boundary inside the image does not split it');
  // Two bytes are still held: the CRLF that separates one part from the
  // next, which is consumed when the following boundary arrives.
  assert.equal(parser.pending, 2);
});

test('frames split across chunks are reassembled, not dropped', async () => {
  const { createMjpegParser } = await loadWebModule('mjpeg.ts');
  const parser = createMjpegParser('magpieframe');

  const image = new Uint8Array(1000).fill(7);
  const stream = part(image);

  // One byte at a time is the worst case a network can hand you, and the one
  // where an off-by-one in the buffering shows up.
  let frames = [];
  for (const byte of stream) frames = frames.concat(parser.push(new Uint8Array([byte])));

  assert.equal(frames.length, 1);
  assert.equal(frames[0].length, 1000);
  assert.ok(frames[0].every((b) => b === 7));
});

test('the boundary is taken from our own header when ingress strips it', async () => {
  const { boundaryFrom, DEFAULT_BOUNDARY } = await loadWebModule('mjpeg.ts');
  const headers = (map) => ({ get: (name) => map[name.toLowerCase()] ?? null });

  // What a direct connection looks like.
  assert.equal(
    boundaryFrom(headers({ 'content-type': 'multipart/x-mixed-replace; boundary=magpieframe' })),
    'magpieframe',
  );
  // What Home Assistant's ingress actually delivers: the parameter is gone,
  // and only the header we add ourselves survives.
  assert.equal(
    boundaryFrom(headers({ 'content-type': 'multipart/x-mixed-replace', 'x-magpie-boundary': 'magpieframe' })),
    'magpieframe',
  );
  // And if even that is stripped, we still know what we sent.
  assert.equal(boundaryFrom(headers({ 'content-type': 'multipart/x-mixed-replace' })), DEFAULT_BOUNDARY);
});

function part(body) {
  const header = new TextEncoder().encode(
    `--magpieframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${body.length}\r\n\r\n`,
  );
  return concat([header, body, new TextEncoder().encode('\r\n')]);
}

function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
