/**
 * How much heap to let V8 use, from how much memory the machine has.
 *
 * Node sizes its own heap limit from total system memory and nothing else: on
 * a 4 GB machine it will happily grow the old space towards 2 GB before it
 * runs a full collection. That is a reasonable default for a laptop running
 * one program. It is the wrong default for a Home Assistant box, where Magpie
 * shares 4 GB with Home Assistant itself, a DNS filter, an ESPHome builder and
 * four ffmpeg processes.
 *
 * The detection pipeline makes a great deal of short-lived garbage — a 4.9 MB
 * letterboxed tensor and a 2.8 MB output tensor per inference, several times a
 * second — so V8 took that permission literally. Resident memory climbed to
 * 1.9 GB, the kernel's out-of-memory killer picked the largest process on the
 * machine, and the Supervisor's watchdog restarted Magpie. Every few hours,
 * for no reason visible in Magpie's own log, which only ever said "Killed".
 *
 * None of that memory was needed. Given a budget, V8 collects inside it.
 */

/** Megabytes of heap to allow, given total system memory in bytes. */
export function heapBudgetMb(totalBytes) {
  const totalMb = Math.floor(totalBytes / (1024 * 1024));
  // An eighth. Magpie's live set is small — models, a few frames, the open
  // events — so the budget is about how much garbage may accumulate before a
  // collection, not about what it needs to hold.
  const share = Math.floor(totalMb / 8);
  // The floor matters more than the ceiling: below roughly 192 MB the ONNX
  // session and the web bundle cannot both load, and a Magpie that will not
  // start is worse than one that uses a little more than its share.
  return Math.max(192, Math.min(768, share));
}

// Run directly, it prints the number for the shell to pass to node. Compared
// through pathToFileURL rather than string concatenation, so this also works
// on a developer's Windows machine, where the two spellings of a path differ.
const { pathToFileURL } = await import('node:url');
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { totalmem } = await import('node:os');
  process.stdout.write(String(heapBudgetMb(totalmem())));
}
