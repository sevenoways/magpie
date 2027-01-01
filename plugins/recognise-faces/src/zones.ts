/**
 * Whether a placed person is somewhere worth looking at a face.
 *
 * Zones already existed, but only Magpie's own detector consulted them: the
 * tracker stamps a track with the zones it has entered. This installation
 * does not run that detector — the Reolink does the detecting — so every
 * camera-triggered event arrived with an empty zone list and the polygons
 * drawn on the Zones tab decided nothing at all.
 *
 * They can decide something here, because by this point the face path has
 * worked out where the person is. One evening's log is the argument: every
 * event was somebody out on the road, four to nine percent of the frame
 * wide, and each cost six runs of the detector and a face pass to conclude
 * what a polygon around the drive would have said immediately.
 */

import { boxArea, boxInZone, type BoundingBox, type Zone } from '@magpie/sdk';

export interface ZoneVerdict {
  /** Whether to carry on and look for a face. */
  allowed: boolean;
  /** The zone they are in, when they are in one. For the log. */
  zone?: string;
  /** Why not, when not. For the log. */
  why?: string;
}

/**
 * Decide whether a person is in a zone that cares about them.
 *
 * Silence is the failure mode to avoid here. A camera with no zones, or
 * with zones that say nothing about people, must go on behaving exactly as
 * it did — otherwise drawing one polygon for vehicles would quietly stop
 * every face in the house being recognised, and the only evidence would be
 * faces that no longer appear.
 */
export function zoneVerdict(
  box: BoundingBox,
  zones: readonly Zone[] | undefined,
  label: string,
): ZoneVerdict {
  if (!zones?.length) return { allowed: true };

  // Only the zones that have an opinion about this label. A zone listing
  // "car" is not a statement about where people matter.
  const relevant = zones.filter((zone) => !zone.labels?.length || zone.labels.includes(label));
  if (!relevant.length) return { allowed: true };

  // Said about a car as well as a person since 3.7.0, so the wording has
  // to survive both: "they are outside driveway" about a Skoda reads like
  // a bug in the log.
  const subject = label === 'person' ? 'they are' : `the ${label} is`;

  for (const zone of relevant) {
    if (!boxInZone(box, zone.polygon)) continue;
    // minArea is the zone's own guard against distant noise, and the whole
    // point of this is to stop paying attention to distant noise.
    if (zone.minArea && boxArea(box) < zone.minArea) {
      return {
        allowed: false,
        zone: zone.name,
        why:
          `${subject} in ${zone.name} but covers ` +
          `${(boxArea(box) * 100).toFixed(1)}% of the frame, under its ` +
          `${(zone.minArea * 100).toFixed(1)}%`,
      };
    }
    return { allowed: true, zone: zone.name };
  }

  return {
    allowed: false,
    why: `${subject} outside ${relevant.map((zone) => zone.name).join(', ')}`,
  };
}
