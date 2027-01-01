import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { DetectionEvent, Logger } from '@magpie/sdk';

/** One person recognised on an event, and how close the match was. */
export interface RecognisedPerson {
  name: string;
  /** 0..1. Absent where the match was recorded without one. */
  score?: number;
}

export interface StoredEvent extends DetectionEvent {
  snapshotPath?: string;
  /** Who Magpie recognised on this event, if anyone. The best-scoring of
   *  {@link personNames}, kept as its own field because almost everything
   *  that shows an event wants exactly one name. */
  personName?: string;
  /** How close that match was, 0..1. */
  personScore?: number;
  /** Everyone recognised on this event, best first.
   *
   *  One event is one detection, not one person: the camera reports a family
   *  walking up the drive once, and all of them belong on it. Empty for
   *  events from before 3.8.0 and for events with nobody recognised. */
  personNames: RecognisedPerson[];
  /** The plate read off a vehicle on this event, if one was. */
  plateText?: string;
  /** The weakest character in that reading, 0..1. */
  plateScore?: number;
  /** What the plate is called, where it has been named. */
  plateName?: string;
}

export interface EventQuery {
  cameraId?: string;
  label?: string;
  zone?: string;
  /** Epoch ms, inclusive. */
  since?: number;
  until?: number;
  limit?: number;
  offset?: number;
}

interface EventRow {
  id: string;
  camera_id: string;
  label: string;
  top_score: number;
  started_at: number;
  ended_at: number | null;
  zones: string;
  box: string | null;
  snapshot_path: string | null;
  person_name: string | null;
  person_score: number | null;
  person_names: string | null;
  plate_text: string | null;
  plate_score: number | null;
  plate_name: string | null;
}

/**
 * Event persistence.
 *
 * Uses node:sqlite, which ships with Node, so Magpie has no native build step
 * at all — a genuine advantage over the usual better-sqlite3 route when the
 * target is somebody's home server rather than a controlled container.
 */
export class EventStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string, private readonly log: Logger) {
    mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'magpie.db');
    this.db = new DatabaseSync(file);
    // WAL lets the API read while the pipeline writes, which matters because
    // event writes land in bursts exactly when somebody is watching the UI.
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.migrate();
    this.closeOrphanedEvents();
    this.log.info(`event store ready at ${file}`);
  }

  /**
   * Close events that were still open when the last run stopped.
   *
   * An event stays open while its object is still in view, and the dashboard
   * treats any event without an end time as happening *now* — it draws a box
   * for it on the live view. A restart leaves those events open forever,
   * because the pipeline that would have ended them is gone, so a detection
   * from half an hour ago sits pinned to the picture claiming to be current.
   *
   * They end at the time they started: the real end is unknowable after the
   * fact, and an understated duration is a smaller lie than an open event that
   * never ends.
   */
  private closeOrphanedEvents(): void {
    const open = this.db
      .prepare('SELECT COUNT(*) AS n FROM events WHERE ended_at IS NULL')
      .get() as { n: number };
    if (!open.n) return;

    this.db.exec('UPDATE events SET ended_at = started_at WHERE ended_at IS NULL');
    this.log.info(
      `closed ${open.n} event(s) left open by a previous run; they cannot still be happening`,
    );
  }

  /** A value that should outlive a restart. Used for knowing where footage
   *  was written last time, which is how orphaned storage is found at all. */
  getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?')
      .run(key, value, value);
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id            TEXT PRIMARY KEY,
        camera_id     TEXT NOT NULL,
        label         TEXT NOT NULL,
        top_score     REAL NOT NULL,
        started_at    INTEGER NOT NULL,
        ended_at      INTEGER,
        zones         TEXT NOT NULL DEFAULT '[]',
        box           TEXT,
        snapshot_path TEXT,
        person_name   TEXT,
        person_score  REAL,
        person_names  TEXT,
        plate_text    TEXT,
        plate_score   REAL,
        plate_name    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_started  ON events (started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_camera   ON events (camera_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_label    ON events (label, started_at DESC);

      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // person_name and person_score arrived in 2.2.0, and the table above is
    // only created when it is absent — so an install with events already in
    // it would never get the columns. Asking SQLite what it has is cheaper
    // and clearer than adding them and swallowing the error.
    const columns = this.db.prepare('PRAGMA table_info(events)').all() as { name: string }[];
    const have = new Set(columns.map((c) => c.name));
    if (!have.has('person_name')) this.db.exec('ALTER TABLE events ADD COLUMN person_name TEXT');
    if (!have.has('person_score')) this.db.exec('ALTER TABLE events ADD COLUMN person_score REAL');
    // person_names arrived in 3.8.0, when the face hunt stopped giving up
    // after the first face it found. One column rather than a table of its
    // own, and JSON rather than a delimiter, for the same reasons `zones`
    // and `box` are: a name is free text and may hold a comma, the set is
    // read whole or not at all, and node:sqlite is not guaranteed to have
    // been built with the JSON functions a join would want.
    //
    // person_name is still the best-scoring of them. Everything that reads
    // an event — the list, the badge, clearPerson's WHERE — goes on working
    // unchanged and says what it always said, which is why this is an extra
    // column and not a replacement for that one.
    if (!have.has('person_names')) this.db.exec('ALTER TABLE events ADD COLUMN person_names TEXT');
    // The plate columns arrived in 3.3.0, for the same reason and by the
    // same route. plate_name is stored rather than looked up at read time
    // so that the events list still says what it said at the time: renaming
    // a plate should not silently rewrite last month's history, and
    // forgetting one should clear it explicitly, as renamePlate does.
    if (!have.has('plate_text')) this.db.exec('ALTER TABLE events ADD COLUMN plate_text TEXT');
    if (!have.has('plate_score')) this.db.exec('ALTER TABLE events ADD COLUMN plate_score REAL');
    if (!have.has('plate_name')) this.db.exec('ALTER TABLE events ADD COLUMN plate_name TEXT');
  }

  /** Record who was recognised on an event.
   *
   *  Separate from upsertEvent because it arrives late: the face pass runs
   *  after the person has been located, a couple of seconds behind the event
   *  itself, by which time the tracker may have written the row several
   *  times. Folding it into the upsert would mean every ordinary update
   *  carrying a name it does not know and clearing one it does. */
  setPerson(id: string, name: string | undefined, score: number | undefined): void {
    this.db
      .prepare('UPDATE events SET person_name = ?, person_score = ?, person_names = ? WHERE id = ?')
      .run(name ?? null, score ?? null, name ? JSON.stringify([{ name, score }]) : null, id);
  }

  /** Add someone to an event that may already have somebody on it.
   *
   *  This is what a recognised face calls, in place of setPerson, because
   *  one event is one *detection*, not one person: a family walks up the
   *  drive together and the camera reports it once. Before 3.8.0 the third
   *  face to be recognised overwrote the second, which overwrote the first,
   *  and the event ended up claiming whoever happened to be looked at last.
   *
   *  Idempotent on (event, name) and keeps the better score, because the
   *  same person is often recognised in two of the frames tried and the
   *  event should not then list them twice. */
  addPerson(id: string, name: string, score: number | undefined): void {
    const people = this.peopleOn(id).filter((person) => person.name !== name);
    const had = this.peopleOn(id).find((person) => person.name === name);
    people.push({ name, score: Math.max(score ?? 0, had?.score ?? 0) || undefined });
    this.writePeople(id, people);
  }

  /** Everyone recorded on an event, best first. */
  peopleOn(id: string): RecognisedPerson[] {
    const row = this.db.prepare('SELECT person_names FROM events WHERE id = ?').get(id) as
      | { person_names: string | null }
      | undefined;
    return safeParse<RecognisedPerson[]>(row?.person_names ?? '[]', []);
  }

  /** Store a set of people on an event, keeping person_name in step.
   *
   *  person_name is the best-scoring of them. It is not redundant: it is
   *  what the events list shows, what the badge reads, and what clearPerson
   *  matches on, none of which were taught about the list and none of which
   *  need to be. */
  private writePeople(id: string, people: RecognisedPerson[]): void {
    const ranked = [...people].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    const best = ranked[0];
    this.db
      .prepare('UPDATE events SET person_name = ?, person_score = ?, person_names = ? WHERE id = ?')
      .run(
        best?.name ?? null,
        best?.score ?? null,
        ranked.length ? JSON.stringify(ranked) : null,
        id,
      );
  }

  /** Take a name off every event that lists it, and say how many changed.
   *
   *  The companion to clearPerson's UPDATE: that one can only see the single
   *  best name, so on its own it would leave a forgotten person still named
   *  in the list behind it. Done in JavaScript rather than SQL because the
   *  column is JSON and node:sqlite may have no JSON functions. */
  private dropFromLists(keep: (name: string) => boolean): number {
    const rows = this.db
      .prepare('SELECT id, person_names FROM events WHERE person_names IS NOT NULL')
      .all() as { id: string; person_names: string | null }[];
    let changed = 0;
    for (const row of rows) {
      const people = safeParse<RecognisedPerson[]>(row.person_names ?? '[]', []);
      const left = people.filter((person) => keep(person.name));
      if (left.length === people.length) continue;
      this.writePeople(row.id, left);
      changed += 1;
    }
    return changed;
  }

  /** Record the plate read on an event.
   *
   *  Late for the same reason a face is: the plate pass runs after the
   *  vehicle has been located. `name` is whatever the gallery called it at
   *  the time, and may be undefined for a plate nobody has named. */
  setPlate(id: string, text: string | undefined, score: number | undefined, name?: string): void {
    this.db
      .prepare('UPDATE events SET plate_text = ?, plate_score = ?, plate_name = ? WHERE id = ?')
      .run(text ?? null, score ?? null, name ?? null, id);
  }

  /** Put a name on every event carrying this plate, and say how many.
   *
   *  Naming a plate is retrospective on purpose, unlike the stored-at-the-
   *  time rule above: the whole point of naming 12D12345 is to learn that
   *  every one of those arrivals was your own car. Passing undefined
   *  withdraws the name, which is what forgetting a plate must do — an
   *  events list that goes on calling it "Our car" is asserting something
   *  the Plates tab no longer believes. */
  renamePlate(text: string, name: string | undefined): number {
    const result = this.db
      .prepare('UPDATE events SET plate_name = ? WHERE plate_text = ?')
      .run(name ?? null, text);
    return Number(result.changes ?? 0);
  }

  /** Every plate seen, newest first, with how often and when.
   *
   *  The backing list for the Plates tab: you cannot name a plate you have
   *  not seen, and the count is what tells you which are worth naming. A
   *  plate read once at 41% is probably a misread of one read forty times. */
  plateTally(limit = 200): {
    text: string;
    name?: string;
    count: number;
    bestScore: number;
    lastSeen: number;
    cameraId: string;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT plate_text AS text, MAX(plate_name) AS name, COUNT(*) AS count,
                MAX(plate_score) AS bestScore, MAX(started_at) AS lastSeen,
                MAX(camera_id) AS cameraId
         FROM events WHERE plate_text IS NOT NULL
         GROUP BY plate_text ORDER BY lastSeen DESC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      text: String(r.text),
      name: r.name == null ? undefined : String(r.name),
      count: Number(r.count),
      bestScore: Number(r.bestScore ?? 0),
      lastSeen: Number(r.lastSeen),
      cameraId: String(r.cameraId),
    }));
  }

  /** Rename a zone everywhere it was recorded, and say how many events moved.
   *
   *  Zones are stored on an event as a JSON array of names, so a rename in
   *  the config alone would leave last month's events pointing at a zone
   *  that no longer exists — the Events tab filtering on "driveway" and
   *  finding nothing, while every row still says "drive". Renaming reaches
   *  backwards for the same reason naming a plate does.
   *
   *  Scoped to one camera because zone names are only unique within one:
   *  two cameras may each have a "drive" and they are different places. */
  renameZone(cameraId: string, from: string, to: string): number {
    const rows = this.db
      .prepare('SELECT id, zones FROM events WHERE camera_id = ? AND zones LIKE ?')
      .all(cameraId, `%"${from}"%`) as { id: string; zones: string }[];

    let moved = 0;
    const update = this.db.prepare('UPDATE events SET zones = ? WHERE id = ?');
    for (const row of rows) {
      const names = safeParse<string[]>(row.zones, []);
      if (!names.includes(from)) continue;
      // Deduplicated, because renaming "drive" to "driveway" on an event
      // already in both would otherwise list the zone twice.
      const renamed = [...new Set(names.map((n) => (n === from ? to : n)))];
      update.run(JSON.stringify(renamed), row.id);
      moved += 1;
    }
    return moved;
  }

  /** Take a name off every event that carries it, and say how many.
   *
   *  For when a person is forgotten. The events keep happening — somebody
   *  did walk past the door — but the claim about who it was has been
   *  withdrawn, and an interface that goes on showing a withdrawn name is
   *  asserting something its own People tab no longer believes. That is how
   *  a stranger stayed labelled as a householder after the householder had
   *  been deleted.
   *
   *  By name rather than by id, because the name is all the row has. Two
   *  people who share a name share this, which is the right answer anyway:
   *  the badge says the name, so clearing the name clears what was shown. */
  clearPerson(name: string): number {
    // The list first: writePeople rewrites person_name from whoever is left,
    // so an event that held this person and somebody else keeps the somebody
    // else rather than going blank.
    const pruned = this.dropFromLists((listed) => listed !== name);
    const result = this.db
      .prepare('UPDATE events SET person_name = NULL, person_score = NULL WHERE person_name = ?')
      .run(name);
    return Math.max(pruned, Number(result.changes ?? 0));
  }

  /** Take off any name that is not in the list, and say how many.
   *
   *  The caller is the gallery, which is the only thing that knows who
   *  exists. An empty list clears every name, and that is correct: nobody is
   *  known, so nothing can be claimed. The caller is responsible for not
   *  calling it when it merely failed to read its own file. */
  keepOnlyPeople(names: string[]): number {
    const allowed = new Set(names);
    const pruned = this.dropFromLists((listed) => allowed.has(listed));
    if (!names.length) {
      const all = this.db
        .prepare('UPDATE events SET person_name = NULL, person_score = NULL WHERE person_name IS NOT NULL')
        .run();
      return Math.max(pruned, Number(all.changes ?? 0));
    }
    const holes = names.map(() => '?').join(', ');
    const result = this.db
      .prepare(
        `UPDATE events SET person_name = NULL, person_score = NULL
         WHERE person_name IS NOT NULL AND person_name NOT IN (${holes})`,
      )
      .run(...names);
    return Math.max(pruned, Number(result.changes ?? 0));
  }

  /** Insert or update an event. Called on every new/update/end transition, so
   *  it must be idempotent on id. */
  upsertEvent(event: DetectionEvent): void {
    this.db
      .prepare(
        `INSERT INTO events (id, camera_id, label, top_score, started_at, ended_at, zones, box)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           label      = excluded.label,
           top_score  = max(events.top_score, excluded.top_score),
           ended_at   = COALESCE(excluded.ended_at, events.ended_at),
           zones      = excluded.zones,
           box        = excluded.box`,
      )
      .run(
        event.id,
        event.cameraId,
        event.label,
        event.topScore,
        event.startedAt,
        event.endedAt ?? null,
        JSON.stringify(event.zones),
        event.box ? JSON.stringify(event.box) : null,
      );
  }

  setSnapshotPath(eventId: string, snapshotPath: string): void {
    this.db.prepare('UPDATE events SET snapshot_path = ? WHERE id = ?').run(snapshotPath, eventId);
  }

  getEvent(id: string): StoredEvent | undefined {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as
      | EventRow
      | undefined;
    return row ? rowToEvent(row) : undefined;
  }

  queryEvents(query: EventQuery = {}): StoredEvent[] {
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (query.cameraId) {
      where.push('camera_id = ?');
      params.push(query.cameraId);
    }
    if (query.label) {
      where.push('label = ?');
      params.push(query.label);
    }
    if (query.since !== undefined) {
      where.push('started_at >= ?');
      params.push(query.since);
    }
    if (query.until !== undefined) {
      where.push('started_at <= ?');
      params.push(query.until);
    }
    if (query.zone) {
      // zones is a JSON array; a LIKE on the quoted name is exact enough here
      // and avoids requiring the JSON1 extension.
      where.push('zones LIKE ?');
      params.push(`%"${query.zone}"%`);
    }

    const limit = Math.min(Math.max(query.limit ?? 100, 1), 1000);
    const offset = Math.max(query.offset ?? 0, 0);
    const sql = `SELECT * FROM events
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY started_at DESC
       LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const rows = this.db.prepare(sql).all(...params) as unknown as EventRow[];
    return rows.map(rowToEvent);
  }

  countEvents(query: EventQuery = {}): number {
    const rows = this.queryEvents({ ...query, limit: 1000, offset: 0 });
    return rows.length;
  }

  /** Delete event rows older than the retention window and report them in
   *  full, so the stills saved with them can be removed alongside them.
   *
   *  The whole row, not just the id: the files are named by event id but they
   *  live under the camera's directory, and the caller cannot know which
   *  camera an expired event belonged to from an id alone. Returning ids is
   *  how the snapshot of every expired event came to be left on disk. */
  pruneEvents(retainDays: number): StoredEvent[] {
    const cutoff = Date.now() - retainDays * 86_400_000;
    const rows = this.db
      .prepare('SELECT * FROM events WHERE started_at < ?')
      .all(cutoff) as unknown as EventRow[];
    if (!rows.length) return [];
    this.db.prepare('DELETE FROM events WHERE started_at < ?').run(cutoff);
    return rows.map(rowToEvent);
  }

  /**
   * Delete one event, returning what was deleted.
   *
   * The row goes first and the caller removes the files, because a row
   * pointing at footage that is gone is a broken entry in the UI, while
   * footage whose row is gone is merely a file nobody looks at — and the next
   * retention sweep over the directory finds it anyway.
   */
  deleteEvent(id: string): StoredEvent | undefined {
    const event = this.getEvent(id);
    if (!event) return undefined;
    this.db.prepare('DELETE FROM events WHERE id = ?').run(id);
    return event;
  }

  stats(): { events: number; oldestEvent?: number } {
    const events = (
      this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as unknown as { n: number }
    ).n;
    const oldest = this.db.prepare('SELECT MIN(started_at) AS t FROM events').get() as unknown as {
      t: number | null;
    };
    return { events, oldestEvent: oldest.t ?? undefined };
  }

  close(): void {
    try {
      this.db.close();
    } catch (err) {
      this.log.debug(`closing database: ${(err as Error).message}`);
    }
  }
}

function rowToEvent(row: EventRow): StoredEvent {
  return {
    id: row.id,
    cameraId: row.camera_id,
    label: row.label,
    topScore: row.top_score,
    startedAt: row.started_at,
    endedAt: row.ended_at ?? undefined,
    state: row.ended_at ? 'end' : 'update',
    zones: safeParse<string[]>(row.zones, []),
    box: row.box ? safeParse(row.box, undefined) : undefined,
    hasSnapshot: !!row.snapshot_path,
    snapshotPath: row.snapshot_path ?? undefined,
    personName: row.person_name ?? undefined,
    personScore: row.person_score ?? undefined,
    personNames: safeParse<RecognisedPerson[]>(row.person_names ?? '[]', []),
    plateText: row.plate_text ?? undefined,
    plateScore: row.plate_score ?? undefined,
    plateName: row.plate_name ?? undefined,
  };
}

function safeParse<T>(json: string, fallback: T): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}
