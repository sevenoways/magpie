import v8 from 'node:v8';
import type { Logger } from '@magpie/sdk';

/**
 * Watching Magpie's own memory.
 *
 * This exists because of how it reads when it goes wrong. Magpie ran on a 4 GB
 * Raspberry Pi alongside Home Assistant; every few hours the add-on stopped,
 * and the whole of its log on the subject was one word:
 *
 *     Killed
 *
 * That is the kernel's out-of-memory killer, and it does not explain itself to
 * the process it kills — there is nothing to catch and nothing to log, because
 * SIGKILL cannot be handled. The explanation was in the host's journal, which
 * means a terminal on the machine, which is exactly what a Home Assistant user
 * does not have. So Magpie now says where it stands while it still can.
 */

export interface MemorySnapshot {
  /** Resident set: what the kernel counts when deciding whom to kill. */
  rss: number;
  heapUsed: number;
  /** What V8 will let the heap grow to, which is the number that matters. */
  heapLimit: number;
  /** Tensors and frame buffers: large, and outside the heap figure. */
  external: number;
}

/** Share of the heap limit above which the figure is worth a warning rather
 *  than a debug line. Below this, growth is just V8 using what it was given. */
const PRESSURE = 0.85;

export function isUnderPressure(snapshot: MemorySnapshot): boolean {
  if (snapshot.heapLimit <= 0) return false;
  return snapshot.heapUsed / snapshot.heapLimit >= PRESSURE;
}

/** One line a person can act on, rather than four numbers in bytes. */
export function describeMemory(snapshot: MemorySnapshot): string {
  const mb = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MB`;
  const share = snapshot.heapLimit > 0
    ? ` (${Math.round((snapshot.heapUsed / snapshot.heapLimit) * 100)}% of its budget)`
    : '';
  return (
    `memory: ${mb(snapshot.rss)} resident, ` +
    `heap ${mb(snapshot.heapUsed)} of ${mb(snapshot.heapLimit)}${share}, ` +
    `${mb(snapshot.external)} in buffers`
  );
}

export function readMemory(): MemorySnapshot {
  const usage = process.memoryUsage();
  return {
    rss: usage.rss,
    heapUsed: usage.heapUsed,
    heapLimit: v8.getHeapStatistics().heap_size_limit,
    external: usage.external + usage.arrayBuffers,
  };
}

/**
 * How often to look, and how often to say so.
 *
 * These were one number — ten minutes — and that made the watch useless for
 * the failure it was most needed for. V8 reached its heap limit and aborted the
 * process about twenty minutes after each start, which is two samples, and both
 * of them fell in the flat part of the climb. The add-on log therefore said
 * nothing at all about memory before `FATAL ERROR: Reached heap limit`, and the
 * only evidence that the heap was the problem came from the Supervisor
 * reporting exit code 134.
 *
 * So looking and reporting are now separate. Looking is cheap — two counters
 * and no allocation worth mentioning — and happens every half minute, which
 * catches a climb while there is still log left to write it in. Reporting stays
 * at ten minutes for the ordinary debug line, so a healthy install reads as
 * quietly as it did before.
 */
const SAMPLE_INTERVAL_MS = 30_000;
const REPORT_INTERVAL_MS = 600_000;

/** Once under pressure, a warning a minute. Enough to show the slope in the
 *  log; not enough to bury what else is happening. */
const PRESSURE_REPEAT_MS = 60_000;

/** What the watch remembers between samples. */
export interface WatchState {
  lastReport: number;
  lastWarning: number;
  underPressure: boolean;
}

export function freshWatchState(): WatchState {
  return { lastReport: -Infinity, lastWarning: -Infinity, underPressure: false };
}

/**
 * Decide what, if anything, to say about one sample.
 *
 * Pure, and separate from the timer, because the policy is the part worth
 * pinning down: when the heap is filling, the first crossing must be reported
 * however recently something else was, and when it is not, a sample every half
 * minute must not become a log line every half minute.
 */
export function considerSample(
  snapshot: MemorySnapshot,
  state: WatchState,
  at: number,
): { level: 'warn' | 'debug' | 'silent'; message?: string; state: WatchState } {
  if (isUnderPressure(snapshot)) {
    const first = !state.underPressure;
    if (first || at - state.lastWarning >= PRESSURE_REPEAT_MS) {
      return {
        level: 'warn',
        message:
          `${describeMemory(snapshot)} — close to the limit. ` +
          'If this machine runs out, the kernel stops Magpie without warning.',
        state: { lastReport: at, lastWarning: at, underPressure: true },
      };
    }
    return { level: 'silent', state: { ...state, underPressure: true } };
  }
  if (at - state.lastReport >= REPORT_INTERVAL_MS) {
    return {
      level: 'debug',
      message: describeMemory(snapshot),
      state: { ...state, lastReport: at, underPressure: false },
    };
  }
  return { level: 'silent', state: { ...state, underPressure: false } };
}

/**
 * Report memory periodically, and complain when it is close to the limit.
 *
 * Returns a function that stops the watch.
 */
export function startMemoryWatch(opts: {
  log: Logger;
  /** Sampling interval. Reporting follows the constants above, not this. */
  intervalMs?: number;
  read?: () => MemorySnapshot;
  now?: () => number;
  /** Sizes of the collections the process keeps, appended to each report.
   *  A figure for the heap says there is a problem; this says where. */
  counts?: () => Record<string, number>;
}): () => void {
  const read = opts.read ?? readMemory;
  const now = opts.now ?? Date.now;
  let state = freshWatchState();

  const describeCounts = (): string => {
    if (!opts.counts) return '';
    try {
      const entries = Object.entries(opts.counts());
      if (!entries.length) return '';
      return ` — ${entries.map(([k, v]) => `${k} ${v}`).join(', ')}`;
    } catch {
      // Instrumentation must never be the thing that breaks the process it
      // is instrumenting.
      return '';
    }
  };

  const sample = (): void => {
    const verdict = considerSample(read(), state, now());
    state = verdict.state;
    if (verdict.level === 'warn') opts.log.warn(verdict.message! + describeCounts());
    else if (verdict.level === 'debug') opts.log.debug(verdict.message! + describeCounts());
  };

  sample();
  const timer = setInterval(sample, opts.intervalMs ?? SAMPLE_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
