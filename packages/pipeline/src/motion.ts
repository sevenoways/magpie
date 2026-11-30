import type { BoundingBox, MotionConfig, Zone } from '@magpie/sdk';
import { pointInPolygon } from '@magpie/sdk';

/**
 * Cell size for region grouping, in motion-grid pixels.
 *
 * Motion is detected per pixel but reported per cell. Grouping into cells is
 * what turns a scatter of changed pixels into a handful of usable regions, and
 * it costs nothing compared with true connected-component labelling.
 */
const CELL = 8;

/** How quickly the reference frame follows the live image, 0..1 per update.
 *
 *  This is the knob that absorbs dawn, dusk and a cloud crossing the sun. Too
 *  low and every lighting change reads as motion for minutes; too high and a
 *  person standing still fades into the background and stops being detected. */
const REFERENCE_ALPHA = 0.08;

export interface MotionResult {
  motion: boolean;
  /** Fraction of unmasked pixels that changed, 0..1. */
  magnitude: number;
  /** Changed regions, in normalised 0..1 frame coordinates. */
  regions: BoundingBox[];
}

/**
 * Frame-differencing motion detector.
 *
 * The cheapest useful signal in the whole system, and the reason a machine can
 * watch a dozen cameras at once: inference only runs when this says something
 * moved. It works on luma derived from the RGB frame the detect pipeline
 * already produced, so it adds no decode cost.
 */
export class MotionDetector {
  private readonly gridWidth: number;
  private readonly gridHeight: number;
  /** Reference ("background") luma, one byte per grid pixel. */
  private reference?: Float32Array;
  /** Scratch buffer for the current frame's luma, reused to avoid allocating
   *  a new array for every frame at every camera. */
  private readonly luma: Uint8Array;
  /** Precomputed per-grid-pixel mask: true means ignore. Computed once,
   *  because polygon tests per pixel per frame would be ruinous. */
  private maskLookup?: Uint8Array;
  private maskedPixelCount = 0;

  constructor(
    /** Width of the RGB frames that will be fed in. */
    private readonly frameWidth: number,
    private readonly frameHeight: number,
    private config: MotionConfig,
    /** Downsample factor applied before differencing. Motion does not need
     *  full detect resolution, and halving each axis quarters the work. */
    private readonly downsample = 2,
  ) {
    this.gridWidth = Math.max(1, Math.floor(frameWidth / downsample));
    this.gridHeight = Math.max(1, Math.floor(frameHeight / downsample));
    this.luma = new Uint8Array(this.gridWidth * this.gridHeight);
    this.rebuildMask();
  }

  updateConfig(config: MotionConfig): void {
    const masksChanged = JSON.stringify(config.masks) !== JSON.stringify(this.config.masks);
    this.config = config;
    if (masksChanged) this.rebuildMask();
  }

  /** Drop the learned background, e.g. after a camera reconnects and the view
   *  may have changed entirely. */
  reset(): void {
    this.reference = undefined;
  }

  /**
   * Precompute which grid pixels are masked out.
   *
   * Masks exist for the parts of a view you can never do anything about: a
   * public pavement, a neighbour's window, a timestamp overlay that changes
   * every single second and would otherwise read as permanent motion.
   */
  private rebuildMask(): void {
    const masks = this.config.masks;
    if (!masks.length) {
      this.maskLookup = undefined;
      this.maskedPixelCount = 0;
      return;
    }
    const lookup = new Uint8Array(this.gridWidth * this.gridHeight);
    let masked = 0;
    for (let y = 0; y < this.gridHeight; y++) {
      const ny = (y + 0.5) / this.gridHeight;
      for (let x = 0; x < this.gridWidth; x++) {
        const nx = (x + 0.5) / this.gridWidth;
        for (const mask of masks) {
          if (pointInPolygon({ x: nx, y: ny }, mask.polygon)) {
            lookup[y * this.gridWidth + x] = 1;
            masked++;
            break;
          }
        }
      }
    }
    this.maskLookup = lookup;
    this.maskedPixelCount = masked;
  }

  /**
   * Feed one RGB24 frame.
   *
   * The first frame only establishes the background, so it never reports
   * motion: without this guard every camera would fire an event the instant it
   * came online.
   */
  process(rgb: Buffer): MotionResult {
    this.extractLuma(rgb);
    const total = this.gridWidth * this.gridHeight;
    const considered = total - this.maskedPixelCount;

    if (!this.reference) {
      this.reference = Float32Array.from(this.luma);
      return { motion: false, magnitude: 0, regions: [] };
    }

    const reference = this.reference;
    const mask = this.maskLookup;
    const threshold = this.config.threshold;
    const cellsX = Math.ceil(this.gridWidth / CELL);
    const cellsY = Math.ceil(this.gridHeight / CELL);
    const cellHits = new Uint16Array(cellsX * cellsY);
    let changed = 0;

    for (let y = 0; y < this.gridHeight; y++) {
      const rowStart = y * this.gridWidth;
      const cellRow = (y / CELL) | 0;
      for (let x = 0; x < this.gridWidth; x++) {
        const i = rowStart + x;
        if (mask && mask[i]) continue;
        const delta = Math.abs(this.luma[i]! - reference[i]!);
        if (delta > threshold) {
          changed++;
          cellHits[cellRow * cellsX + ((x / CELL) | 0)]! += 1;
        }
      }
    }

    const magnitude = considered > 0 ? changed / considered : 0;
    const motion = magnitude >= this.config.minMagnitude;

    // Only fold the live frame into the background while the scene is quiet.
    // Updating during motion would erase the very object we are trying to
    // detect, and a person who pauses would vanish from the difference.
    if (!motion) {
      for (let i = 0; i < total; i++) {
        reference[i] = reference[i]! + REFERENCE_ALPHA * (this.luma[i]! - reference[i]!);
      }
    }

    return {
      motion,
      magnitude,
      regions: motion ? this.groupRegions(cellHits, cellsX, cellsY) : [],
    };
  }

  /** Convert RGB24 to downsampled luma in the scratch buffer. */
  private extractLuma(rgb: Buffer): void {
    const step = this.downsample;
    const fw = this.frameWidth;
    for (let y = 0; y < this.gridHeight; y++) {
      const srcRow = y * step * fw;
      const dstRow = y * this.gridWidth;
      for (let x = 0; x < this.gridWidth; x++) {
        const src = (srcRow + x * step) * 3;
        // Rec. 601 luma, integer-weighted to stay off the float path.
        const r = rgb[src] ?? 0;
        const g = rgb[src + 1] ?? 0;
        const b = rgb[src + 2] ?? 0;
        this.luma[dstRow + x] = (r * 77 + g * 150 + b * 29) >> 8;
      }
    }
  }

  /**
   * Merge adjacent active cells into bounding boxes.
   *
   * A flood fill over the coarse cell grid, which is small enough that this is
   * negligible work. The result is a few meaningful regions rather than
   * hundreds of isolated pixels, which is what a detector can actually use to
   * decide where to look.
   */
  private groupRegions(cellHits: Uint16Array, cellsX: number, cellsY: number): BoundingBox[] {
    // A cell counts as active once a small fraction of it changed. Requiring a
    // single pixel would make sensor noise look like a region.
    const minHits = Math.max(2, Math.floor((CELL * CELL) / 16));
    const visited = new Uint8Array(cellsX * cellsY);
    const regions: BoundingBox[] = [];
    const stack: number[] = [];

    for (let start = 0; start < cellHits.length; start++) {
      if (visited[start] || (cellHits[start] ?? 0) < minHits) continue;
      let minX = cellsX;
      let minY = cellsY;
      let maxX = -1;
      let maxY = -1;
      stack.push(start);
      visited[start] = 1;

      while (stack.length) {
        const idx = stack.pop()!;
        const cx = idx % cellsX;
        const cy = (idx / cellsX) | 0;
        if (cx < minX) minX = cx;
        if (cy < minY) minY = cy;
        if (cx > maxX) maxX = cx;
        if (cy > maxY) maxY = cy;

        // 8-connected, so a diagonal smear of movement stays one region.
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= cellsX || ny >= cellsY) continue;
            const n = ny * cellsX + nx;
            if (visited[n] || (cellHits[n] ?? 0) < minHits) continue;
            visited[n] = 1;
            stack.push(n);
          }
        }
      }

      if (maxX < 0) continue;
      regions.push({
        x: (minX * CELL) / this.gridWidth,
        y: (minY * CELL) / this.gridHeight,
        width: Math.min(1, ((maxX + 1) * CELL) / this.gridWidth) - (minX * CELL) / this.gridWidth,
        height: Math.min(1, ((maxY + 1) * CELL) / this.gridHeight) - (minY * CELL) / this.gridHeight,
      });
    }

    // Largest first: callers that only want the primary region of interest can
    // take the head of the list.
    return regions.sort((a, b) => b.width * b.height - a.width * a.height).slice(0, 10);
  }
}

/** Whether any part of a motion region falls inside at least one zone.
 *  Used to discard motion that is real but happening somewhere we do not
 *  care about. */
export function regionsIntersectZones(regions: BoundingBox[], zones: Zone[]): boolean {
  if (!zones.length) return true;
  for (const region of regions) {
    const corners = [
      { x: region.x, y: region.y },
      { x: region.x + region.width, y: region.y },
      { x: region.x, y: region.y + region.height },
      { x: region.x + region.width, y: region.y + region.height },
      { x: region.x + region.width / 2, y: region.y + region.height / 2 },
    ];
    for (const zone of zones) {
      for (const corner of corners) {
        if (pointInPolygon(corner, zone.polygon)) return true;
      }
    }
  }
  return false;
}
