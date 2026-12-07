/**
 * Asking "does any event cover this moment?" thousands of times.
 *
 * The retention sweep asks it once per segment, against every event window
 * inside the event retention period. It used to do that with
 * `windows.some(...)`, which is a linear scan: on the install this was written
 * for, 33,870 segments against 15,827 windows is 536 million comparisons per
 * camera, in one synchronous run with nothing to yield at.
 *
 * Measured there: the sweep blocked the event loop completely. A timer set for
 * every second during it fired zero times. That is why Magpie's own memory
 * watch never logged a word before the process died, and why the Supervisor
 * spent minutes reporting
 *
 *     Ingress error: Cannot connect to host 172.30.33.1:8099
 *
 * while the add-on was, as far as it knew, running. Nothing was wrong with the
 * answers it produced. It just produced them with the lights off.
 *
 * So: sort the windows once, then binary-search. The trick for overlapping
 * intervals is the prefix maximum — windows sorted by their start, with the
 * largest end seen so far at each position. A segment overlaps something if,
 * among the windows starting at or before the segment's end, the furthest any
 * of them reaches is at or after the segment's start.
 */

export interface Window {
  from: number;
  to: number;
}

export class WindowIndex {
  private readonly starts: number[];

  /** maxTo[i] is the largest `to` among windows 0..i, which is what makes a
   *  binary search sound when the windows overlap each other. */
  private readonly maxTo: number[];

  constructor(windows: readonly Window[]) {
    const sorted = [...windows].sort((a, b) => a.from - b.from);
    this.starts = new Array(sorted.length);
    this.maxTo = new Array(sorted.length);
    let running = -Infinity;
    for (let i = 0; i < sorted.length; i += 1) {
      const w = sorted[i]!;
      this.starts[i] = w.from;
      running = Math.max(running, w.to);
      this.maxTo[i] = running;
    }
  }

  get size(): number {
    return this.starts.length;
  }

  /** True when some window overlaps [from, to]. Inclusive at both ends, which
   *  is what the linear version it replaces did. */
  overlaps(from: number, to: number): boolean {
    if (!this.starts.length) return false;
    // The last window that begins at or before the range ends. Anything later
    // begins after the range and cannot touch it.
    let lo = 0;
    let hi = this.starts.length - 1;
    let last = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.starts[mid]! <= to) {
        last = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (last < 0) return false;
    return this.maxTo[last]! >= from;
  }
}
