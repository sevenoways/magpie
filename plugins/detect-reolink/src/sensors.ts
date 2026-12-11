/**
 * Which Home Assistant sensor belongs to which Magpie camera.
 *
 * Written as a flat string because this has to be settable from the add-on's
 * options page, which only does scalars, and the config file it would
 * otherwise live in cannot be reached from Home Assistant's own file editor.
 * So: `rln8-410-ch1=binary_sensor.front_door_person` pairs, separated by
 * commas or newlines.
 */

export interface SensorLink {
  cameraId: string;
  entityId: string;
  /** What this sensor means, taken from the end of the entity id. */
  label: string;
}

/**
 * Labels worth acting on, and what Magpie calls them.
 *
 * Reolink's own names on the left. `person` is the one that matters for
 * faces; the others are here because the same wiring gives them for free and
 * they are what the cameras are actually watching for.
 */
const LABELS: Record<string, string> = {
  person: 'person',
  vehicle: 'car',
  animal: 'animal',
  pet: 'animal',
  motion: 'motion',
};

/** The trailing word of an entity id, which is how Reolink names these. */
export function labelFor(entityId: string): string | undefined {
  const last = entityId.split('_').pop()?.toLowerCase();
  return last ? LABELS[last] : undefined;
}

/**
 * Parse the mapping.
 *
 * Deliberately forgiving about whitespace and separators and deliberately
 * strict about shape: a typo here means a camera silently never fires, which
 * is the kind of failure that looks like a broken feature rather than a
 * broken setting. Anything unparseable is returned as a problem for the
 * caller to log rather than dropped.
 */
export function parseSensorLinks(raw: string): { links: SensorLink[]; problems: string[] } {
  const links: SensorLink[] = [];
  const problems: string[] = [];

  for (const piece of raw.split(/[,\n]/)) {
    const entry = piece.trim();
    if (!entry) continue;

    const at = entry.indexOf('=');
    if (at === -1) {
      problems.push(`"${entry}" is not cameraId=entity_id`);
      continue;
    }

    const cameraId = entry.slice(0, at).trim();
    const entityId = entry.slice(at + 1).trim();
    if (!cameraId || !entityId) {
      problems.push(`"${entry}" is not cameraId=entity_id`);
      continue;
    }
    if (!entityId.startsWith('binary_sensor.')) {
      problems.push(`"${entityId}" is not a binary_sensor`);
      continue;
    }

    const label = labelFor(entityId);
    if (!label) {
      problems.push(`"${entityId}" does not end in person, vehicle, animal, pet or motion`);
      continue;
    }

    // Last one wins rather than both firing: the same camera and sensor
    // listed twice should not produce two events for one person.
    const already = links.findIndex((l) => l.entityId === entityId);
    if (already !== -1) links.splice(already, 1);

    links.push({ cameraId, entityId, label });
  }

  return { links, problems };
}

/** Every entity to subscribe to, each once. */
export function entityIds(links: SensorLink[]): string[] {
  return [...new Set(links.map((l) => l.entityId))];
}
