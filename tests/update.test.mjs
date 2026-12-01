/**
 * Version comparison and manifest reading.
 *
 * Small functions, but they decide whether the dashboard tells someone their
 * NVR is out of date. Getting "0.10.0 is older than 0.9.0" wrong is the
 * classic way to do that, so it is pinned here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, parseManifestVersion } from '../packages/core/dist/api.js';

test('versions compare by number, not by text', () => {
  assert.ok(compareVersions('0.2.3', '0.2.2') > 0);
  assert.ok(compareVersions('0.2.2', '0.2.3') < 0);
  assert.equal(compareVersions('0.2.3', '0.2.3'), 0);
  // The one that catches string comparison: "0.10.0" sorts before "0.9.0" as
  // text and after it as a version.
  assert.ok(compareVersions('0.10.0', '0.9.0') > 0);
  assert.ok(compareVersions('1.0.0', '0.99.99') > 0);
  // Missing parts are zero, so 1.2 and 1.2.0 are the same version.
  assert.equal(compareVersions('1.2', '1.2.0'), 0);
  assert.ok(compareVersions('1.2.1', '1.2') > 0);
});

test('a version that cannot be read compares as equal rather than newer', () => {
  // Returning "newer" on nonsense would nag everyone to install nothing.
  assert.equal(compareVersions('nonsense', '0.2.3'), 0);
  assert.equal(compareVersions('0.2.3', 'nonsense'), 0);
});

test('the version is read out of an add-on manifest', () => {
  const manifest = [
    'name: Magpie NVR',
    'version: "0.2.3"',
    'slug: magpie',
    'description: >-',
    '  version: 9.9.9 in prose, which is not the version',
  ].join('\n');
  assert.equal(parseManifestVersion(manifest), '0.2.3');

  // Unquoted is as valid as quoted.
  assert.equal(parseManifestVersion('version: 1.4\nslug: x'), '1.4');
  // And something that is not a manifest reads as "cannot tell", not a throw.
  assert.equal(parseManifestVersion('<!doctype html><html>404</html>'), undefined);
  assert.equal(parseManifestVersion(''), undefined);
});
