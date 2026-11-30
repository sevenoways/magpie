/** Normalised geometry. All coordinates are 0..1 relative to frame width/height,
 *  so zones and masks survive a resolution change or a substream swap. */

export interface Point {
  x: number;
  y: number;
}

/** Normalised bounding box, origin top-left. */
export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A closed polygon in normalised coordinates. */
export type Polygon = Point[];

export function boxCentre(box: BoundingBox): Point {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

export function boxArea(box: BoundingBox): number {
  return Math.max(0, box.width) * Math.max(0, box.height);
}

/** Intersection-over-union of two boxes. Used for detection de-duplication
 *  and for tracking an object across frames. */
export function iou(a: BoundingBox, b: BoundingBox): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const overlap = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (overlap <= 0) return 0;
  const union = boxArea(a) + boxArea(b) - overlap;
  if (union <= 0) return 0;
  // Clamp: the ratio is mathematically at most 1, but floating-point error can
  // push identical boxes a hair above it, which is surprising for callers that
  // compare against an exact bound.
  return Math.min(1, overlap / union);
}

/** Centre-to-centre distance between two boxes, in normalised units. */
export function centreDistance(a: BoundingBox, b: BoundingBox): number {
  const ca = boxCentre(a);
  const cb = boxCentre(b);
  return Math.hypot(ca.x - cb.x, ca.y - cb.y);
}

/** Ray-casting point-in-polygon test. */
export function pointInPolygon(point: Point, polygon: Polygon): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const pi = polygon[i];
    const pj = polygon[j];
    if (!pi || !pj) continue;
    const intersects =
      pi.y > point.y !== pj.y > point.y &&
      point.x < ((pj.x - pi.x) * (point.y - pi.y)) / (pj.y - pi.y) + pi.x;
    if (intersects) inside = !inside;
  }
  return inside;
}

/** Whether a detection counts as "in" a zone.
 *
 *  We test the bottom-centre of the box rather than the centroid, because for
 *  people and vehicles that point is where the object meets the ground. A
 *  person standing at the edge of a driveway zone should register as in the
 *  driveway, not in whatever is behind their head. */
export function boxInZone(box: BoundingBox, zone: Polygon): boolean {
  return pointInPolygon({ x: box.x + box.width / 2, y: box.y + box.height }, zone);
}
