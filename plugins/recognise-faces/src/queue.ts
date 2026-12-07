/**
 * The queue of faces waiting to be named.
 *
 * It is bounded, because a camera on a street would otherwise fill the disk
 * with the faces of strangers nobody will ever name. Which forty are kept is
 * the whole question, and the answer is not "the forty most recently added".
 *
 * Adding used to put each new face at the front and trim the tail. That is
 * right while faces arrive in the order they happen, and wrong the moment they
 * do not: a scan of stored footage walks backwards through the archive, so
 * every face it found went in front of the one before it, and the trim threw
 * away the newest. Scanning a week left the forty oldest faces on disk and
 * discarded yesterday's, which is the opposite of what the scan was for.
 *
 * So the order is a property of the faces — when the person was there — and
 * not of the order they happened to be discovered in.
 */

export interface Queued {
  /** When the person was there. Not when the face was found. */
  at: number;
}

export interface Trimmed<T> {
  kept: T[];
  evicted: T[];
}

/** Newest first, capped. The evicted ones are handed back so their pictures
 *  can be deleted rather than left behind. */
export function newestFirst<T extends Queued>(faces: T[], max: number): Trimmed<T> {
  // Stable, so faces from the same moment keep the order they arrived in.
  const ordered = [...faces].sort((a, b) => b.at - a.at);
  return { kept: ordered.slice(0, max), evicted: ordered.slice(max) };
}

/** The default cap. Forty is about as many strangers as anyone will work
 *  through in one sitting. */
export const DEFAULT_MAX_UNKNOWN = 40;

/**
 * The hard ceiling on the configured cap.
 *
 * Two jpegs are kept per face — the crop and the scene it came from — so a
 * cap is a disk budget as much as a list length. Two thousand is generous for
 * going back over an archive and still bounded, which is the point of having
 * a cap at all.
 */
export const MAX_MAX_UNKNOWN = 2_000;

/**
 * Read the cap out of plugin settings.
 *
 * Anything unusable falls back to the default rather than failing to load:
 * a typo in a config file should not cost somebody their face recognition.
 * `onBad` is how the caller says so in the log.
 */
export function capFromSettings(
  value: unknown,
  onBad?: (why: string) => void,
): number {
  if (value === undefined) return DEFAULT_MAX_UNKNOWN;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    onBad?.(`max_unknown must be a number; ignoring ${JSON.stringify(value)}`);
    return DEFAULT_MAX_UNKNOWN;
  }
  const whole = Math.floor(value);
  if (whole < 1) {
    onBad?.(`max_unknown must be at least 1; ignoring ${value}`);
    return DEFAULT_MAX_UNKNOWN;
  }
  if (whole > MAX_MAX_UNKNOWN) {
    onBad?.(`max_unknown is capped at ${MAX_MAX_UNKNOWN}; using that instead of ${value}`);
    return MAX_MAX_UNKNOWN;
  }
  return whole;
}
