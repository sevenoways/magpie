import { readdir, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Removing footage left behind when dataDir moves.
 *
 * Moving storage — to a NAS, to a bigger disk — leaves everything written
 * before the move stranded. Retention only ever looks at the current
 * directory, so those files are never touched again and the space is never
 * returned. Doing it by hand needs a shell, which on a Home Assistant machine
 * means installing a terminal to delete a folder.
 *
 * So Magpie can do it, under conditions narrow enough to be safe. This will
 * never delete a path simply because it was asked to: it removes only the
 * entries Magpie itself creates, only from a directory that contains nothing
 * else, and never from the directory currently in use. A general "delete this
 * path" endpoint on a service that mounts /media and /share read-write would
 * be a far worse thing to own than the problem it solves.
 */

/** Everything Magpie creates inside a data directory. Nothing else is ever
 *  removed, and anything else present makes the directory ineligible. */
export const MAGPIE_ENTRIES = [
  'recordings',
  'clips',
  'snapshots',
  'plugins',
  'magpie.db',
  'magpie.db-wal',
  'magpie.db-shm',
];

/** Paths that are mount points or system directories rather than a data
 *  directory, whatever they happen to contain. */
const PROTECTED = new Set([
  '/',
  '/data',
  '/config',
  '/addon_config',
  '/addon_configs',
  '/homeassistant',
  '/media',
  '/share',
  '/backup',
  '/ssl',
  '/root',
  '/tmp',
  '/usr',
  '/var',
  '/etc',
  '/app',
]);

export interface CleanupRefusal {
  ok: false;
  reason: string;
}

export interface CleanupAllowed {
  ok: true;
  target: string;
}

/**
 * Decide whether a path may be cleaned up, on the path alone.
 *
 * Pure, so the rules can be tested without a filesystem — and these are the
 * rules that matter, because the one thing that must never happen is deleting
 * the footage currently being recorded.
 */
export function assessCleanup(opts: {
  target: string;
  /** Directories in use right now: the current data dir and the database. */
  inUse: string[];
}): CleanupAllowed | CleanupRefusal {
  const target = normalise(opts.target);

  // Absolute on either platform. The add-on is Linux, but Magpie also runs on
  // a developer's Windows machine, where "C:/magpie" is absolute and is not a
  // POSIX path — and a check that only understood POSIX refused every path it
  // was given there while working perfectly on the Pi.
  if (!isAbsolute(target)) {
    return { ok: false, reason: `${opts.target} is not an absolute path` };
  }
  if (PROTECTED.has(target)) {
    return { ok: false, reason: `${target} is a system or mount directory, not a data directory` };
  }
  if (segmentsBelowRoot(target) < 2) {
    // /media/magpie is the shallowest shape worth allowing; /magpie is not.
    return { ok: false, reason: `${target} is too close to the root to be a data directory` };
  }

  for (const used of opts.inUse) {
    const current = normalise(used);
    if (target === current) {
      return { ok: false, reason: `${target} is in use right now` };
    }
    if (isInside(target, current) || isInside(current, target)) {
      return {
        ok: false,
        reason: `${target} overlaps ${current}, which is in use right now`,
      };
    }
  }

  return { ok: true, target };
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

/**
 * Is this file somewhere under that directory?
 *
 * Used before deleting a file whose path came out of the database. The paths
 * in there were written by Magpie itself, so this should never refuse
 * anything — which is the point: a database that has been edited, moved
 * between machines, or filled in by some future bug should not be able to
 * talk the server into deleting a file outside its own data directory.
 */
export function isInsideDir(child: string, parent: string): boolean {
  return isInside(normalise(child), normalise(parent));
}

/** One spelling for a path, whichever platform and whichever separators it
 *  arrived with, so two names for one directory compare equal. */
function normalise(value: string): string {
  const slashed = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return path.posix.normalize(slashed || '/');
}

/** POSIX absolute, or Windows drive-absolute. */
function isAbsolute(target: string): boolean {
  return target.startsWith('/') || /^[A-Za-z]:\//.test(target);
}

/** How deep a path is below its root, counting a drive letter as the root
 *  rather than as a directory. */
function segmentsBelowRoot(target: string): number {
  const withoutDrive = target.replace(/^[A-Za-z]:/, '');
  return withoutDrive.split('/').filter(Boolean).length;
}

export interface DirectoryReport {
  path: string;
  exists: boolean;
  /** Magpie's own entries that are present. */
  entries: string[];
  /** Anything else, which makes the directory ineligible for cleanup. */
  unexpected: string[];
  bytes: number;
}

/** Look at a directory without changing anything. */
export async function inspectDataDir(target: string): Promise<DirectoryReport> {
  const report: DirectoryReport = {
    path: target,
    exists: false,
    entries: [],
    unexpected: [],
    bytes: 0,
  };

  let names: string[];
  try {
    names = await readdir(target);
    report.exists = true;
  } catch {
    return report;
  }

  for (const name of names) {
    if (MAGPIE_ENTRIES.includes(name)) report.entries.push(name);
    else report.unexpected.push(name);
  }
  report.bytes = await directorySize(target);
  return report;
}

/**
 * Remove Magpie's own directories, and then the directory itself if nothing
 * else is left in it.
 *
 * Refuses when anything unexpected is present rather than deleting around it:
 * a directory holding someone else's files is not one Magpie put there, and
 * the cost of being wrong is somebody's data.
 */
export async function removeDataDir(target: string): Promise<{ removed: string[]; bytes: number }> {
  const report = await inspectDataDir(target);
  if (!report.exists) throw new Error(`${target} does not exist`);
  if (report.unexpected.length) {
    throw new Error(
      `${target} holds files Magpie did not create (${report.unexpected.slice(0, 5).join(', ')}` +
        `${report.unexpected.length > 5 ? ', …' : ''}), so it will not be removed`,
    );
  }
  if (!report.entries.length) {
    throw new Error(`${target} does not look like a Magpie data directory`);
  }

  const bytes = report.bytes;
  const removed: string[] = [];
  for (const name of report.entries) {
    await rm(path.join(target, name), { recursive: true, force: true });
    removed.push(name);
  }
  // rmdir, not rm: it removes the directory only when it is empty, which is
  // exactly the guard wanted. A directory that filled up again while we
  // worked is one to leave alone, and rm would have taken it regardless.
  await rmdir(target).catch(() => undefined);

  return { removed, bytes };
}

/**
 * Find data directories Magpie is no longer using.
 *
 * Remembering where footage went last time only helps from the moment the
 * remembering exists: an install that moved its storage before this was
 * written has nothing recorded, and its old directory stays invisible. So the
 * mapped roots are also scanned, one level deep, for directories that have
 * Magpie's shape.
 *
 * Shape, not name. A directory counts only if it holds Magpie's own
 * subdirectories and nothing else at all, which is a far stronger claim than
 * matching "magpie" in a path, and it is the same test that later decides
 * whether removal is allowed.
 */
export async function findStrandedDataDirs(opts: {
  roots: string[];
  inUse: string[];
}): Promise<DirectoryReport[]> {
  const found: DirectoryReport[] = [];
  const seen = new Set<string>();

  for (const root of opts.roots) {
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      continue;
    }

    for (const name of names) {
      const candidate = path.join(root, name);
      if (seen.has(candidate)) continue;
      seen.add(candidate);

      if (!assessCleanup({ target: candidate, inUse: opts.inUse }).ok) continue;

      const report = await inspectDataDir(candidate);
      if (!report.exists || report.unexpected.length) continue;
      // One stray directory with a familiar name is not enough: it has to
      // hold the directories a running Magpie creates.
      const hasFootage = report.entries.includes('recordings') || report.entries.includes('clips');
      if (!hasFootage) continue;

      found.push(report);
    }
  }

  return found.sort((a, b) => b.bytes - a.bytes);
}

/** Bytes used below a directory. Walked rather than stat'd, because the size
 *  of a directory entry says nothing about what is under it. */
async function directorySize(target: string): Promise<number> {
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        try {
          total += (await stat(full)).size;
        } catch {
          // A file deleted while walking is not an error worth failing on.
        }
      }
    }
  };
  await walk(target);
  return total;
}
