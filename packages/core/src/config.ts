import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { DEFAULT_CONFIG, type CameraConfig, type MagpieConfig } from '@magpie/sdk';

export interface LoadedConfig {
  config: MagpieConfig;
  /** Absolute path the config was read from. */
  file: string;
  /** Absolute path of the local override file, if one was found and applied. */
  localFile?: string;
  /** Dotted paths the local file overrode, for logging. Never their values:
   *  the whole point of the local file is that it holds the secrets. */
  overrides: string[];
  /** True when the file did not exist and defaults were written out. */
  created: boolean;
  /** Non-fatal problems worth telling the user about rather than crashing on. */
  warnings: string[];
}

/** The override file sits beside config.yaml and is gitignored. Camera
 *  passwords, an MQTT password and the HomeKit pairing code are credentials,
 *  but config.yaml is meant to be committed — so the tracked file carries the
 *  setup and this one carries the secrets. */
export function localConfigPath(mainFile: string): string {
  const dir = path.dirname(path.resolve(mainFile));
  const base = path.basename(mainFile).replace(/\.ya?ml$/i, '');
  return path.join(dir, `${base}.local.yaml`);
}

/**
 * Read config.yaml, merge it over the defaults, and validate.
 *
 * Config is YAML on disk because a camera setup is something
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
    return { config, file: absolute, overrides: [], created: true, warnings };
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

  // The local layer is merged over the tracked file BEFORE validation, so a
  // camera that exists only in the local file is validated like any other and
  // a bad value there produces the same warning.
  const localPath = localConfigPath(absolute);
  const local = await readYamlMapping(localPath);
  const overrides: string[] = [];
  const layered = local
    ? (mergeLayers(parsed as Record<string, unknown>, local, [], overrides) as Partial<MagpieConfig>)
    : (parsed as Partial<MagpieConfig>);

  const config = mergeConfig(DEFAULT_CONFIG, layered, warnings);
  return {
    config,
    file: absolute,
    ...(local ? { localFile: localPath } : {}),
    overrides,
    created: false,
    warnings,
  };
}

/** Read a YAML mapping, or undefined if the file is absent. A present but
 *  malformed file is an error: silently ignoring an override file would mean
 *  starting with no camera passwords and no obvious reason why. */
async function readYamlMapping(file: string): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = YAML.parse(raw) ?? {};
  } catch (err) {
    throw new Error(`could not parse ${file}: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${file} must contain a YAML mapping at the top level`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Layer one raw config mapping over another, recording the dotted paths that
 * changed.
 *
 * Mappings merge key by key, so the local file can set
 * `plugins.mqtt-ha.password` without restating the rest of the MQTT block.
 * Arrays replace wholesale rather than concatenating, because `labels` and
 * `zones` are complete statements of intent — appending to them would make it
 * impossible to remove an entry from the local file.
 *
 * `cameras` is the one exception: it is matched by `id`, since the reason to
 * override a camera is almost always to supply its password, and positional
 * matching would silently attach that password to whichever camera happened to
 * be listed first.
 */
export function mergeLayers(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
  at: string[] = [],
  changed: string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };

  for (const [key, value] of Object.entries(override)) {
    const here = [...at, key];
    const existing = out[key];

    if (at.length === 0 && key === 'cameras') {
      out[key] = mergeCameraLists(existing, value, changed);
      continue;
    }
    if (isPlainObject(existing) && isPlainObject(value)) {
      out[key] = mergeLayers(existing, value, here, changed);
      continue;
    }
    out[key] = value;
    changed.push(here.join('.'));
  }

  return out;
}

function mergeCameraLists(base: unknown, override: unknown, changed: string[]): unknown {
  if (!Array.isArray(override)) {
    changed.push('cameras');
    return override;
  }
  const result = Array.isArray(base) ? [...base] : [];

  for (const [index, incoming] of override.entries()) {
    if (!isPlainObject(incoming) || typeof incoming.id !== 'string') {
      // No id to match on: keep it, and let validateCamera explain the problem
      // in the same voice as every other bad camera.
      result.push(incoming);
      changed.push(`cameras[${index}]`);
      continue;
    }
    const id = incoming.id;
    const target = result.findIndex((c) => isPlainObject(c) && c.id === id);
    if (target === -1) {
      result.push(incoming);
      changed.push(`cameras.${id} (added)`);
      continue;
    }
    const before = result[target] as Record<string, unknown>;
    result[target] = mergeLayers(before, incoming, [`cameras.${id}`], changed);
  }

  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ZoneSaveResult {
  /** The file actually edited. */
  file: string;
  /** True when the local override file also sets zones for this camera, so the
   *  edit just written will be overridden on the next load. Worth saying out
   *  loud: otherwise the zone editor appears to save and then silently fail. */
  shadowed: boolean;
}

/**
 * Persist one camera's zones by editing the YAML in place.
 *
 * It would be far less code to re-serialise the whole config, and that is what
 * this used to do — but the config a running Magpie holds is the defaults plus
 * the tracked file plus the local override file, all flattened together.
 * Writing that back would copy every default into config.yaml, destroy the
 * comments, and — worst — copy the HomeKit pairing code and camera passwords
 * out of the gitignored file into the tracked one. So this edits only the
 * `zones` key of the one camera, in whichever file declares it.
 */
export async function saveZones(
  mainFile: string,
  cameraId: string,
  zones: unknown,
): Promise<ZoneSaveResult> {
  const absolute = path.resolve(mainFile);
  const localPath = localConfigPath(absolute);

  const mainDoc = await readYamlDocument(absolute);
  const mainIndex = mainDoc ? cameraIndex(mainDoc, cameraId) : -1;
  if (mainDoc && mainIndex !== -1) {
    mainDoc.setIn(['cameras', mainIndex, 'zones'], mainDoc.createNode(zones));
    await writeFile(absolute, mainDoc.toString({ lineWidth: 100 }), 'utf8');
    const local = await readYamlMapping(localPath).catch(() => undefined);
    return { file: absolute, shadowed: localDeclaresZones(local, cameraId) };
  }

  // Declared only in the local file, so that is where the zones belong.
  const localDoc = await readYamlDocument(localPath);
  const localIndex = localDoc ? cameraIndex(localDoc, cameraId) : -1;
  if (localDoc && localIndex !== -1) {
    localDoc.setIn(['cameras', localIndex, 'zones'], localDoc.createNode(zones));
    await writeFile(localPath, localDoc.toString({ lineWidth: 100 }), 'utf8');
    return { file: localPath, shadowed: false };
  }

  throw new Error(`camera "${cameraId}" is not declared in ${absolute} or ${localPath}`);
}

/**
 * Give a camera a name people recognise.
 *
 * Only the name. The id stays, because it is the folder snapshots live in,
 * the MQTT topic, and the foreign key on every event ever recorded; changing
 * it would orphan all three. So "rln8-410-ch1" keeps being what Magpie calls
 * it internally while "Front door" is what everyone reads.
 *
 * Written to whichever file actually declares the camera, on the same
 * reasoning as saveZones: writing to the main file a value the local file
 * overrides produces a rename that appears to work and changes nothing.
 */
export async function saveCameraName(
  mainFile: string,
  cameraId: string,
  name: string,
): Promise<ZoneSaveResult> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('a camera name cannot be empty');
  if (trimmed.length > 64) throw new Error('a camera name must be 64 characters or fewer');

  const absolute = path.resolve(mainFile);
  const localPath = localConfigPath(absolute);

  const mainDoc = await readYamlDocument(absolute);
  const mainIndex = mainDoc ? cameraIndex(mainDoc, cameraId) : -1;
  if (mainDoc && mainIndex !== -1) {
    mainDoc.setIn(['cameras', mainIndex, 'name'], trimmed);
    await writeFile(absolute, mainDoc.toString({ lineWidth: 100 }), 'utf8');
    const local = await readYamlMapping(localPath).catch(() => undefined);
    return { file: absolute, shadowed: localDeclaresName(local, cameraId) };
  }

  const localDoc = await readYamlDocument(localPath);
  const localIndex = localDoc ? cameraIndex(localDoc, cameraId) : -1;
  if (localDoc && localIndex !== -1) {
    localDoc.setIn(['cameras', localIndex, 'name'], trimmed);
    await writeFile(localPath, localDoc.toString({ lineWidth: 100 }), 'utf8');
    return { file: localPath, shadowed: false };
  }

  throw new Error(`camera "${cameraId}" is not declared in ${absolute} or ${localPath}`);
}

function localDeclaresName(local: Record<string, unknown> | undefined, cameraId: string): boolean {
  if (!local || !Array.isArray(local.cameras)) return false;
  return local.cameras.some(
    (camera) =>
      camera && typeof camera === 'object' && (camera as { id?: string }).id === cameraId &&
      (camera as { name?: unknown }).name !== undefined,
  );
}

export interface AddCameraResult {
  /** The tracked file the camera was written to. */
  file: string;
  /** The override file the credentials went to, when there were any. */
  localFile?: string;
}

/**
 * Append a camera to config.yaml, and its credentials to config.local.yaml.
 *
 * The split is the point. A discovered camera arrives as a URL with a password
 * in it, and writing that into the tracked file would put a credential in the
 * file people commit and paste into forum posts. So the tracked file gets the
 * camera with clean URLs, the gitignored file gets the same id with the
 * credentialed ones, and the loader merges them by id at startup. Either file
 * alone is useless to a thief; either file alone is also harmless to share.
 *
 * Edited as YAML documents rather than re-serialised, for the same reason
 * saveZones does it: re-writing the whole config would flatten every default
 * into it and strip the comments that explain the settings.
 */
export async function addCamera(
  mainFile: string,
  camera: { id: string; name?: string; options: Record<string, unknown> },
  secrets?: Record<string, unknown>,
): Promise<AddCameraResult> {
  if (!/^[a-z0-9_-]+$/i.test(camera.id)) {
    // Same rule the loader validates against, enforced before writing rather
    // than after, so a bad id is a refusal and not a camera that silently
    // never appears.
    throw new Error(
      `camera id "${camera.id}" must use only letters, digits, - and _ (it becomes a folder name and an MQTT topic)`,
    );
  }

  const absolute = path.resolve(mainFile);
  const doc = (await readYamlDocument(absolute)) ?? new YAML.Document({});
  if (cameraIndex(doc, camera.id) !== -1) {
    throw new Error(`camera "${camera.id}" is already in ${path.basename(absolute)}`);
  }

  const cameras = doc.get('cameras');
  if (!YAML.isSeq(cameras)) doc.set('cameras', doc.createNode([]));
  const seq = doc.get('cameras') as YAML.YAMLSeq;
  const entry = doc.createNode({
    id: camera.id,
    ...(camera.name ? { name: camera.name } : {}),
    options: camera.options,
  });
  seq.add(entry);
  // An empty "cameras: []" is a flow sequence, and the library keeps that
  // style for anything added to it — so a file written here would come out as
  // one long bracketed line. This is a file people edit by hand, and block
  // style is the whole reason the config is YAML rather than JSON.
  blockStyle(seq);
  blockStyle(entry);
  await writeFile(absolute, doc.toString({ lineWidth: 100 }), 'utf8');

  if (!secrets || !Object.keys(secrets).length) return { file: absolute };

  const localPath = localConfigPath(absolute);
  const localDoc = (await readYamlDocument(localPath)) ?? newLocalDocument();
  if (cameraIndex(localDoc, camera.id) === -1) {
    const localCameras = localDoc.get('cameras');
    if (!YAML.isSeq(localCameras)) localDoc.set('cameras', localDoc.createNode([]));
    const localSeq = localDoc.get('cameras') as YAML.YAMLSeq;
    const localEntry = localDoc.createNode({ id: camera.id, options: secrets });
    localSeq.add(localEntry);
    blockStyle(localSeq);
    blockStyle(localEntry);
  }
  await writeFile(localPath, localDoc.toString({ lineWidth: 100 }), 'utf8');
  return { file: absolute, localFile: localPath };
}

/** Force block style on a node and everything under it. */
function blockStyle(node: unknown): void {
  if (YAML.isSeq(node) || YAML.isMap(node)) {
    node.flow = false;
    for (const item of node.items as unknown[]) {
      if (YAML.isPair(item)) blockStyle(item.value);
      else blockStyle(item);
    }
  }
}

/**
 * Remove a camera from config.yaml and from the override file.
 *
 * The counterpart to addCamera, and it has to clear both: leaving the
 * credentialed half behind would keep a password on disk for a camera that no
 * longer exists, and leaving the tracked half behind would bring the camera
 * back on the next start.
 *
 * Footage is not touched. Deleting a camera's recordings because its entry was
 * removed would be an unpleasant surprise, and retention will clear them on
 * its own schedule.
 */
export async function removeCamera(
  mainFile: string,
  cameraId: string,
): Promise<{ removedFrom: string[] }> {
  const absolute = path.resolve(mainFile);
  const removedFrom: string[] = [];

  for (const file of [absolute, localConfigPath(absolute)]) {
    const doc = await readYamlDocument(file);
    if (!doc) continue;
    const index = cameraIndex(doc, cameraId);
    if (index === -1) continue;
    const cameras = doc.get('cameras') as YAML.YAMLSeq;
    cameras.delete(index);
    await writeFile(file, doc.toString({ lineWidth: 100 }), 'utf8');
    removedFrom.push(file);
  }

  if (!removedFrom.length) {
    throw new Error(`camera "${cameraId}" is not in ${path.basename(absolute)}`);
  }
  return { removedFrom };
}

/** A fresh override file, with the explanation at the top: it is created
 *  automatically, and someone will find it later wondering what it is. */
function newLocalDocument(): YAML.Document {
  const doc = new YAML.Document({});
  doc.commentBefore =
    ' Credentials, merged over config.yaml by id at startup.\n' +
    ' This file is gitignored on purpose: config.yaml is meant to be shared,\n' +
    ' and this is the half that must not be.';
  return doc;
}

async function readYamlDocument(file: string): Promise<YAML.Document | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  // parseDocument keeps comments and formatting, which plain parse discards.
  const doc = YAML.parseDocument(raw);
  return doc.errors.length ? undefined : doc;
}

function cameraIndex(doc: YAML.Document, cameraId: string): number {
  const cameras = doc.get('cameras');
  if (!YAML.isSeq(cameras)) return -1;
  return cameras.items.findIndex((item) => {
    if (!YAML.isMap(item)) return false;
    const id = item.get('id');
    return id === cameraId;
  });
}

function localDeclaresZones(local: Record<string, unknown> | undefined, cameraId: string): boolean {
  if (!local || !Array.isArray(local.cameras)) return false;
  return local.cameras.some(
    (c) => isPlainObject(c) && c.id === cameraId && Array.isArray(c.zones),
  );
}

function renderConfig(config: MagpieConfig): string {
  const header = [
    '# Magpie configuration.',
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
  base: MagpieConfig,
  override: Partial<MagpieConfig>,
  warnings: string[],
): MagpieConfig {
  const merged: MagpieConfig = {
    ...structuredClone(base),
    ...stripUndefined(override),
    motion: { ...base.motion, ...stripUndefined(override.motion ?? {}) },
    detect: { ...base.detect, ...stripUndefined(override.detect ?? {}) },
    events: { ...base.events, ...stripUndefined(override.events ?? {}) },
    // Per key, like the blocks above, and for a reason 3.0.0 learned the
    // hard way: a config file written before a field existed replaces the
    // whole block and leaves the new field undefined. Here that was
    // minFreeGb, and an undefined floor stopped recording on a disk with
    // 536 GB free. Any block spread wholesale is a trap for the next field
    // added to it.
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
  if (merged.events.retainDays <= 0) {
    warnings.push(`events.retainDays must be positive, got ${merged.events.retainDays}; using 30`);
    merged.events.retainDays = 30;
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
export function resolveCameraConfig(config: MagpieConfig, camera: CameraConfig) {
  return {
    motion: { ...config.motion, ...stripUndefined(camera.motion ?? {}) },
    detect: { ...config.detect, ...stripUndefined(camera.detect ?? {}) },
    record: { ...config.record, ...stripUndefined(camera.record ?? {}) },
  };
}
