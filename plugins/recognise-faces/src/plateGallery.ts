import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

/**
 * What the plates are called.
 *
 * Its own file rather than a column on the events, because retention
 * deletes events and a name must outlive them: naming your car and losing
 * it six weeks later when the last arrival ages out would be worse than not
 * offering naming at all. The events carry a copy of the name as it stood
 * when they happened; this is the list that decides it.
 */

export interface KnownPlate {
  /** The characters, uppercase, as the reader produced them. */
  text: string;
  /** What to call it. Absent means seen but not named. */
  name?: string;
  firstSeen: number;
  lastSeen: number;
  /** How many times it has been read. */
  count: number;
  /** The best reading's weakest character, 0..1. */
  bestScore: number;
}

/** The most plates to remember, so a road-facing camera cannot fill a disk. */
export const MAX_PLATES = 500;

/**
 * Decide what a list of plates becomes when one is seen again.
 *
 * Pure, so the counting and the trimming can be tested without a disk. The
 * rule for trimming is named plates first, then most recently seen: a name
 * is a decision somebody made and is never evicted by traffic, which is the
 * whole failure mode of a cache that treats both the same.
 */
export function withSighting(
  plates: KnownPlate[],
  sighting: { text: string; score: number; at: number },
  max = MAX_PLATES,
): KnownPlate[] {
  const next = plates.map((p) => ({ ...p }));
  const found = next.find((p) => p.text === sighting.text);
  if (found) {
    found.count += 1;
    found.lastSeen = Math.max(found.lastSeen, sighting.at);
    found.bestScore = Math.max(found.bestScore, sighting.score);
  } else {
    next.push({
      text: sighting.text,
      firstSeen: sighting.at,
      lastSeen: sighting.at,
      count: 1,
      bestScore: sighting.score,
    });
  }

  if (next.length <= max) return next;
  const named = next.filter((p) => p.name);
  const rest = next
    .filter((p) => !p.name)
    .sort((a, b) => b.lastSeen - a.lastSeen)
    .slice(0, Math.max(0, max - named.length));
  return [...named, ...rest];
}

/**
 * Tidy a name the way a person typed it.
 *
 * Returns undefined for anything that is not a name, which is how the
 * caller is told to refuse rather than to store an empty string and show a
 * blank badge.
 */
export function tidyName(raw: string): string | undefined {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name || name.length > 64) return undefined;
  return name;
}

export class PlateGallery {
  private plates: KnownPlate[] = [];

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw) as { plates?: KnownPlate[] };
      this.plates = Array.isArray(parsed.plates) ? parsed.plates : [];
    } catch {
      // A missing or unreadable gallery is an empty one. Refusing to start
      // because a names file is corrupt would take plate reading down over
      // the least important thing it holds.
      this.plates = [];
    }
  }

  get all(): KnownPlate[] {
    return [...this.plates].sort((a, b) => b.lastSeen - a.lastSeen);
  }

  get named(): KnownPlate[] {
    return this.all.filter((p) => p.name);
  }

  get unnamed(): KnownPlate[] {
    return this.all.filter((p) => !p.name);
  }

  nameFor(text: string): string | undefined {
    return this.plates.find((p) => p.text === text)?.name;
  }

  /** Record a reading, and return what the plate is called. */
  async seen(text: string, score: number, at: number): Promise<string | undefined> {
    this.plates = withSighting(this.plates, { text, score, at });
    await this.save();
    return this.nameFor(text);
  }

  /** Name a plate, or withdraw its name by passing undefined. */
  async setName(text: string, name: string | undefined): Promise<boolean> {
    const plate = this.plates.find((p) => p.text === text);
    if (!plate) return false;
    if (name === undefined) delete plate.name;
    else plate.name = name;
    await this.save();
    return true;
  }

  /** Forget a plate entirely, name and sightings. */
  async forget(text: string): Promise<boolean> {
    const before = this.plates.length;
    this.plates = this.plates.filter((p) => p.text !== text);
    if (this.plates.length === before) return false;
    await this.save();
    return true;
  }

  private async save(): Promise<void> {
    // Written beside and renamed over, so a crash mid-write cannot leave a
    // half-written gallery where the names used to be.
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ plates: this.plates }, null, 2), 'utf8');
    await rename(tmp, this.file);
  }

  static fileIn(dir: string): string {
    return path.join(dir, 'plates.json');
  }
}
