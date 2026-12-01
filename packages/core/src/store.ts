import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { DetectionEvent, Logger } from '@magpie/sdk';

export interface StoredEvent extends DetectionEvent {
  /** Path to the extracted clip, once one exists. */
  clipPath?: string;
  snapshotPath?: string;
}

export interface EventQuery {
  cameraId?: string;
  label?: string;
  zone?: string;
  /** Epoch ms, inclusive. */
  since?: number;
  until?: number;
  /** Only events that have a clip on disk. */
  hasClip?: boolean;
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
  clip_path: string | null;
  snapshot_path: string | null;
}

/**
 * Event and segment persistence.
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
        clip_path     TEXT,
        snapshot_path TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_started  ON events (started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_camera   ON events (camera_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_label    ON events (label, started_at DESC);

      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS segments (
        path       TEXT PRIMARY KEY,
        camera_id  TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        duration   REAL NOT NULL,
        size       INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_segments_camera ON segments (camera_id, started_at DESC);
    `);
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

  setClipPath(eventId: string, clipPath: string): void {
    this.db.prepare('UPDATE events SET clip_path = ? WHERE id = ?').run(clipPath, eventId);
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
    if (query.hasClip) {
      where.push('clip_path IS NOT NULL');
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

  /** Time ranges covered by retained events, for the recorder's retention
   *  sweep. Padded by the pre/post capture window so the footage around an
   *  event is protected too, not just the exact seconds of the detection. */
  eventWindows(paddingSeconds: number, sinceDays: number): Array<{ from: number; to: number }> {
    const since = Date.now() - sinceDays * 86_400_000;
    const rows = this.db
      .prepare('SELECT started_at, ended_at FROM events WHERE started_at >= ?')
      .all(since) as unknown as Array<{ started_at: number; ended_at: number | null }>;
    const pad = paddingSeconds * 1000;
    return rows.map((r) => ({
      from: r.started_at - pad,
      to: (r.ended_at ?? r.started_at) + pad,
    }));
  }

  recordSegment(segment: {
    path: string;
    cameraId: string;
    startedAt: number;
    duration: number;
    size?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO segments (path, camera_id, started_at, duration, size)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET duration = excluded.duration, size = excluded.size`,
      )
      .run(segment.path, segment.cameraId, segment.startedAt, segment.duration, segment.size ?? 0);
  }

  /** Segments for a camera within a window, for timeline scrubbing. */
  querySegments(cameraId: string, from: number, to: number) {
    return this.db
      .prepare(
        `SELECT path, camera_id, started_at, duration, size FROM segments
         WHERE camera_id = ? AND started_at >= ? AND started_at <= ?
         ORDER BY started_at ASC`,
      )
      .all(cameraId, from, to) as unknown as Array<{
      path: string;
      camera_id: string;
      started_at: number;
      duration: number;
      size: number;
    }>;
  }

  /** Forget segment rows whose files the recorder has deleted, so the table
   *  does not grow forever and the timeline stops offering dead links. */
  pruneSegments(existingPaths: Set<string>, cameraId: string): number {
    const rows = this.db
      .prepare('SELECT path FROM segments WHERE camera_id = ?')
      .all(cameraId) as unknown as Array<{ path: string }>;
    const stale = rows.filter((r) => !existingPaths.has(r.path));
    if (!stale.length) return 0;
    const del = this.db.prepare('DELETE FROM segments WHERE path = ?');
    for (const row of stale) del.run(row.path);
    return stale.length;
  }

  /** Delete event rows older than the event retention window and report them
   *  in full, so clips and snapshots can be removed alongside them.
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

  stats(): { events: number; segments: number; oldestEvent?: number } {
    const events = (
      this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as unknown as { n: number }
    ).n;
    const segments = (
      this.db.prepare('SELECT COUNT(*) AS n FROM segments').get() as unknown as { n: number }
    ).n;
    const oldest = this.db.prepare('SELECT MIN(started_at) AS t FROM events').get() as unknown as {
      t: number | null;
    };
    return { events, segments, oldestEvent: oldest.t ?? undefined };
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
    hasClip: !!row.clip_path,
    hasSnapshot: !!row.snapshot_path,
    clipPath: row.clip_path ?? undefined,
    snapshotPath: row.snapshot_path ?? undefined,
  };
}

function safeParse<T>(json: string, fallback: T): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}
