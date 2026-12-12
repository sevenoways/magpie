/**
 * Every plugin must export a factory, not a class.
 *
 * The loader does `factory()`. A class passes `typeof === 'function'` and
 * type-checks against the same signature, then throws "Class constructor
 * cannot be invoked without 'new'" at startup — so the plugin is simply
 * absent, with nothing wrong anywhere you would think to look. That shipped
 * once; this is here so it cannot ship twice.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const pluginsDir = path.resolve(import.meta.dirname, '..', 'plugins');

const plugins = [];
for (const name of await readdir(pluginsDir)) {
  const dir = path.join(pluginsDir, name);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    continue;
  }
  if (manifest.magpie?.plugin) {
    plugins.push({ name, entry: path.resolve(dir, manifest.magpie.plugin) });
  }
}

test('there are plugins to check', () => {
  assert.ok(plugins.length >= 6, `found ${plugins.length}`);
});

for (const { name, entry } of plugins) {
  test(`${name} loads the way the loader loads it`, async () => {
    const module = await import(pathToFileURL(entry).href);
    assert.equal(typeof module.default, 'function', 'no default-exported factory');

    // Exactly what packages/core/src/plugins.ts does.
    const plugin = module.default();
    assert.equal(typeof plugin, 'object');
    assert.equal(typeof plugin.id, 'string');
    assert.ok(plugin.id.length, 'a plugin needs an id to be configured by');
    assert.equal(typeof plugin.name, 'string');
    assert.equal(typeof plugin.onLoad, 'function');
  });
}
