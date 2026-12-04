import { createRequire } from 'node:module';

/**
 * The running version.
 *
 * Read from the package manifest rather than written out here. It used to be a
 * literal, and nobody remembered it on a release: the dashboard reported 1.3.0
 * on a 1.6.0 install, and the update check compared the published version
 * against that stale number and so announced an update that was already
 * installed, permanently and with no way for the user to make it stop.
 *
 * One synchronous read at import. The file is beside the code, it is the same
 * manifest npm installed from, and a version that cannot be read should say so
 * rather than claim a number.
 */
function readVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    // ../../../package.json from packages/core/dist: the workspace root, which
    // is /app in the add-on image.
    const pkg = require('../../../package.json') as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const VERSION = readVersion();
