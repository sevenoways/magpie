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

/** Ten minutes: often enough to catch a climb before the kernel does, rare
 *  enough that the log stays readable. */
const WATCH_INTERVAL_MS = 600_000;

/**
 * Report memory periodically, and complain when it is close to the limit.
 *
 * Returns a function that stops the watch.
 */
export function startMemoryWatch(opts: {
  log: Logger;
  intervalMs?: number;
  read?: () => MemorySnapshot;
}): () => void {
  const read = opts.read ?? readMemory;
  const report = (): void => {
    const snapshot = read();
    if (isUnderPressure(snapshot)) {
      opts.log.warn(
        `${describeMemory(snapshot)} — close to the limit. ` +
          'If this machine runs out, the kernel stops Magpie without warning.',
      );
    } else {
      opts.log.debug(describeMemory(snapshot));
    }
  };

  report();
  const timer = setInterval(report, opts.intervalMs ?? WATCH_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
