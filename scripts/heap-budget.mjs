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

/**
 * Megabytes of heap to allow, given total system memory in bytes.
 *
 * `override` wins when it is a sensible number, so that a budget can be
 * changed from the add-on's configuration without a release. That exists
 * because the paragraph below turned out to be wrong in a way that took a
 * working NVR off the air, and the next person to find that out should be
 * able to buy themselves time in thirty seconds.
 */
export function heapBudgetMb(totalBytes, override) {
  if (Number.isFinite(override) && override >= 192 && override <= 4096) {
    return Math.floor(override);
  }
  const totalMb = Math.floor(totalBytes / (1024 * 1024));
  // A quarter, and it used to be an eighth.
  //
  // The eighth came with a sentence saying Magpie's live set is small —
  // models, a few frames, the open events — so the budget was only about how
  // much garbage could pile up between collections. An install with 33,613
  // segments disproved that:
  //
  //     Mark-Compact 490.3 (502.0) -> 488.1 (502.5) MB
  //     FATAL ERROR: Ineffective mark-compacts near heap limit
  //
  // A full collection recovering two megabytes out of four hundred and ninety
  // means that memory is live. Whatever holds it is a bug and is being hunted
  // separately; this is the part that stops a Raspberry Pi aborting every two
  // minutes while that happens, and a quarter of a 4 GB machine is still a
  // long way from the 1.9 GB that got Magpie killed by the kernel.
  const share = Math.floor(totalMb / 4);
  // The floor matters more than the ceiling: below roughly 192 MB the ONNX
  // session and the web bundle cannot both load, and a Magpie that will not
  // start is worse than one that uses a little more than its share.
  return Math.max(192, Math.min(1024, share));
}

// Run directly, it prints the number for the shell to pass to node. Compared
// through pathToFileURL rather than string concatenation, so this also works
// on a developer's Windows machine, where the two spellings of a path differ.
const { pathToFileURL } = await import('node:url');
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { totalmem } = await import('node:os');
  // argv[2] is the add-on's heap_mb option, which is 0 when unset.
  const override = process.argv[2] ? Number(process.argv[2]) : undefined;
  process.stdout.write(String(heapBudgetMb(totalmem(), override)));
}
