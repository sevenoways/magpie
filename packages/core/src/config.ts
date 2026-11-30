import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { DEFAULT_CONFIG, type CameraConfig, type VigilConfig } from '@vigil/sdk';

export interface LoadedConfig {
  config: VigilConfig;
  /** Absolute path the config was read from. */
  file: string;
  /** True when the file did not exist and defaults were written out. */
  created: boolean;
  /** Non-fatal problems worth telling the user about rather than crashing on. */
  warnings: string[];
}

/**
 * Read config.yaml, merge it over the defaults, and validate.
 *
 * Config is YAML on disk, like Frigate's, because a camera setup is something
 * you want in version control and diffable — not buried in a database. The
 * merge is deliberately shallow-per-section: a camera that specifies only
 * `detect.minScore` still inherits every other detect default rather than
 * having to restate the whole block.
 */
export async function loadConfig(file: string): Promise<LoadedConfig> {
  const absolute = path.resolve(file);
  const warnings: string[] = [];

  let raw: string | undefined;
  try {
    raw = await readFile(absolute, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  if (raw === undefined) {
    const config = structuredClone(DEFAULT_CONFIG);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, renderConfig(config), 'utf8');
    return { config, file: absolute, created: true, warnings };
  }

  let parsed: unknown;
  try {
    parsed = YAML.parse(raw) ?? {};
  } catch (err) {
    // A syntax error in config is worth failing loudly on: starting with
    // silently-default settings would be far more confusing than not starting.
    throw new Error(`could not parse ${absolute}: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${absolute} must contain a YAML mapping at the top level`);
  }

  const config = mergeConfig(DEFAULT_CONFIG, parsed as Partial<VigilConfig>, warnings);
  return { config, file: absolute, created: false, warnings };
}

export async function saveConfig(file: string, config: VigilConfig): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, renderConfig(config), 'utf8');
}

function renderConfig(config: VigilConfig): string {
  const header = [
    '# Vigil configuration.',
    '#',
    '# Cameras inherit the top-level motion / detect / record blocks; anything',
    '# set inside a camera overrides just those keys for that camera.',
    '# Zone and mask polygons use normalised 0..1 coordinates, so they survive',
    '# a resolution change.',
    '',
  ].join('\n');
  return `${header}${YAML.stringify(config, { lineWidth: 100 })}`;
}

function mergeConfig(
  base: VigilConfig,
  override: Partial<VigilConfig>,
  warnings: string[],
): VigilConfig {
  const merged: VigilConfig = {
    ...structuredClone(base),
    ...stripUndefined(override),
    motion: { ...base.motion, ...stripUndefined(override.motion ?? {}) },
    detect: { ...base.detect, ...stripUndefined(override.detect ?? {}) },
    record: { ...base.record, ...stripUndefined(override.record ?? {}) },
    plugins: { ...base.plugins, ...(override.plugins ?? {}) },
    cameras: [],
  };

  const cameras = override.cameras ?? [];
  if (!Array.isArray(cameras)) {
    throw new Error('config "cameras" must be a list');
  }

  const seen = new Set<string>();
  for (const [index, camera] of cameras.entries()) {
    const problem = validateCamera(camera, index, seen);
    if (problem) {
      // Skip the bad camera rather than refuse to start: one typo in one
      // camera should not take the other five offline.
      warnings.push(problem);
      continue;
    }
    seen.add(camera.id);
    merged.cameras.push(camera);
  }

  if (merged.motion.fps <= 0) {
    warnings.push(`motion.fps must be positive, got ${merged.motion.fps}; using 5`);
    merged.motion.fps = 5;
  }
  if (merged.detect.maxFps <= 0) {
    warnings.push(`detect.maxFps must be positive, got ${merged.detect.maxFps}; using 5`);
    merged.detect.maxFps = 5;
  }
  if (merged.record.retainEventDays < merged.record.retainDays) {
    warnings.push(
      'record.retainEventDays is lower than record.retainDays, so event footage would be ' +
        'deleted before ordinary footage; raising it to match',
    );
    merged.record.retainEventDays = merged.record.retainDays;
  }

  return merged;
}

function validateCamera(camera: CameraConfig, index: number, seen: Set<string>): string | null {
  if (typeof camera !== 'object' || camera === null) {
    return `cameras[${index}] is not a mapping; skipped`;
  }
  if (!camera.id || typeof camera.id !== 'string') {
    return `cameras[${index}] has no "id"; skipped`;
  }
  if (!/^[a-z0-9_-]+$/i.test(camera.id)) {
    // The id becomes a directory name and an MQTT topic segment, so keep it
    // to characters that are safe in both.
    return `camera "${camera.id}" has an id with unsupported characters (use letters, digits, - and _); skipped`;
  }
  if (seen.has(camera.id)) {
    return `camera id "${camera.id}" is duplicated; the later one is skipped`;
  }
  if (!camera.name) camera.name = camera.id;
  return null;
}

/** Drop explicit undefined values so they do not blow away a default during
 *  the spread merge. YAML nulls are left alone: writing `key: null` is a
 *  deliberate choice to clear something. */
function stripUndefined<T extends object>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

/** Resolve a camera's effective settings by layering its overrides over the
 *  global blocks. Called per camera at start, and again on a config reload. */
export function resolveCameraConfig(config: VigilConfig, camera: CameraConfig) {
  return {
    motion: { ...config.motion, ...stripUndefined(camera.motion ?? {}) },
    detect: { ...config.detect, ...stripUndefined(camera.detect ?? {}) },
    record: { ...config.record, ...stripUndefined(camera.record ?? {}) },
  };
}
