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
