import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type CameraSummary, type Point, type Zone } from '../api';

interface Props {
  cameras: CameraSummary[];
}

/**
 * Which labels a zone speaks for, as one of three choices.
 *
 * zoneVerdict treats a zone with no labels as speaking for everything, and
 * ignores a zone that does not mention the label it is asked about. That is
 * the whole mechanism, and until now there was no way to set it from here:
 * a full-width "Outside my Home" band drawn for people also decided where
 * vehicles were worth reading, which is how a neighbour's parked car came
 * to be run through the plate reader three times.
 */
function appliesTo(labels: string[] | undefined): 'all' | 'person' | 'car' {
  if (!labels?.length) return 'all';
  const person = labels.includes('person');
  const car = labels.includes('car');
  if (person && !car) return 'person';
  if (car && !person) return 'car';
  return 'all';
}

/** Minimum points before a polygon can be closed. */
const MIN_POINTS = 3;

/** Distinct colours for zones, cycled. Chosen to stay legible over both bright
 *  daylight footage and dim night footage. */
const ZONE_COLOURS = ['#4da3ff', '#ffb020', '#35c88a', '#ff4d6a', '#b084ff', '#28c8d8'];

/**
 * Draw detection zones directly on the camera image.
 *
 * Zones are the difference between a system you keep and one you switch off
 * after a week: without them every car on the road triggers the driveway
 * camera. Coordinates are stored normalised 0..1, so a zone drawn today still
 * lines up if the camera's resolution changes later.
 *
 * Saving writes back to config.yaml, keeping the file the single source of
 * truth rather than scattering state between a database and the config.
 */
export function ZoneEditor({ cameras }: Props): JSX.Element {
  const [cameraId, setCameraId] = useState(cameras[0]?.id ?? '');
  const [zones, setZones] = useState<Zone[]>([]);
  const [draft, setDraft] = useState<Point[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [renaming, setRenaming] = useState<number | undefined>();
  const [nameDraft, setNameDraft] = useState('');
  // Renames are collected until Save, because everything else on this
  // screen is. They are keyed by the name the zone had in the config, so
  // renaming twice before saving still tells the server the one move it
  // needs to make rather than a chain it cannot follow.
  const [renames, setRenames] = useState<Map<string, string>>(new Map());
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const canvasRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!cameraId && cameras[0]) setCameraId(cameras[0].id);
  }, [cameras, cameraId]);

  // Load the camera's saved zones from config whenever the selection changes.
  const loadZones = useCallback(async (id: string) => {
    if (!id) return;
    setLoading(true);
    setError(undefined);
    try {
      const config = (await api.config()) as {
        cameras?: Array<{ id: string; zones?: Zone[] }>;
      };
      const camera = config.cameras?.find((c) => c.id === id);
      setZones(camera?.zones ?? []);
      setDraft([]);
      setRenames(new Map());
      setRenaming(undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadZones(cameraId);
  }, [cameraId, loadZones]);

  const addPoint = (event: React.MouseEvent<HTMLDivElement>): void => {
    const element = canvasRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    // Normalise against the rendered box so a resized window does not shift
    // the coordinates.
    const point: Point = {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    };
    setDraft((prev) => [...prev, point]);
    setMessage(undefined);
  };

  const closePolygon = (): void => {
    if (draft.length < MIN_POINTS) return;
    const name = window.prompt('Name for this zone', suggestName(zones));
    if (!name) return;
    setZones((prev) => [...prev, { name, polygon: draft }]);
    setDraft([]);
  };

  const save = async (): Promise<void> => {
    setSaving(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const moves = [...renames].map(([from, to]) => ({ from, to }));
      const { renamedEvents, shadowed } = await api.saveZones(cameraId, zones, moves);
      setRenames(new Map());
      const renamed = moves.length
        ? `, renamed ${moves.length} zone${moves.length === 1 ? '' : 's'}` +
          ` across ${renamedEvents} past event${renamedEvents === 1 ? '' : 's'}`
        : '';
      if (shadowed) {
        setError(
          `Saved to config.yaml, but config.local.yaml also sets zones for this camera and ` +
            `overrides them at the next restart. Remove the zones from the local file, or this ` +
            `change will disappear.`,
        );
      } else {
        setMessage(
          `Saved ${zones.length} zone${zones.length === 1 ? '' : 's'} to config.yaml${renamed}`,
        );
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  /** Apply a pending rename to a zone, in local state only.
   *
   *  Nothing reaches the server until Save, which is how the rest of this
   *  screen behaves and means Revert undoes a rename like any other edit. */
  const applyRename = (index: number): void => {
    const zone = zones[index];
    if (!zone) return;
    const wanted = nameDraft.trim();
    if (!wanted || wanted === zone.name) {
      setRenaming(undefined);
      return;
    }
    // Two zones with one name is not a rename, it is a collision: a box
    // drawn on the drive and a box on the path both called "drive" would
    // make every event ambiguous and no error would ever be shown.
    if (zones.some((z, i) => i !== index && z.name.toLowerCase() === wanted.toLowerCase())) {
      setError(`this camera already has a zone called "${wanted}"`);
      return;
    }

    const original = [...renames].find(([, to]) => to === zone.name)?.[0] ?? zone.name;
    setRenames((prev) => {
      const next = new Map(prev);
      // Renaming back to where it started is not a move, so it is dropped
      // rather than recorded as a no-op the server would have to ignore.
      if (original === wanted) next.delete(original);
      else next.set(original, wanted);
      return next;
    });
    setZones((prev) => prev.map((z, i) => (i === index ? { ...z, name: wanted } : z)));
  };

  const applyAppliesTo = (index: number, value: string): void => {
    setZones((prev) =>
      prev.map((z, i) => {
        if (i !== index) return z;
        // Dropped rather than set to an empty list: "no opinion" is the
        // absence of the field, and writing [] back would be a second way
        // of saying the same thing for the next reader to wonder about.
        if (value === 'all') {
          const { labels: _everything, ...rest } = z;
          return rest;
        }
        return { ...z, labels: [value] };
      }),
    );
    setRenaming(undefined);
    setError(undefined);
  };

  const polygonPoints = (polygon: Point[]): string =>
    polygon.map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(' ');

  const snapshotSrc = useMemo(
    () => (cameraId ? api.snapshotUrl(cameraId) : undefined),
    // A fresh snapshot each time the camera changes; drawing zones against a
    // stale frame is how zones end up in the wrong place.
    [cameraId],
  );

  if (!cameras.length) {
    return (
      <div className="panel">
        <div className="empty">
          <strong>No cameras configured</strong>
          Add a camera to <code>config/config.yaml</code> first.
        </div>
      </div>
    );
  }

  return (
    <div className="split">
      <section className="panel">
        <div className="panel-head">
          <h2>Zones</h2>
          <div className="filters">
            <select
              value={cameraId}
              onChange={(e) => setCameraId(e.target.value)}
              aria-label="Camera to edit"
            >
              {cameras.map((camera) => (
                <option key={camera.id} value={camera.id}>
                  {camera.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div
          className="editor-canvas"
          ref={canvasRef}
          onClick={addPoint}
          role="presentation"
          style={{ margin: 16, marginBottom: 0 }}
        >
          {snapshotSrc && <img src={snapshotSrc} alt="" />}
          <svg viewBox="0 0 100 100" preserveAspectRatio="none">
            {zones.map((zone, index) => {
              const colour = ZONE_COLOURS[index % ZONE_COLOURS.length];
              return (
                <g key={`${zone.name}-${index}`}>
                  <polygon
                    points={polygonPoints(zone.polygon)}
                    fill={colour}
                    fillOpacity="0.16"
                    stroke={colour}
                    strokeWidth="0.4"
                    vectorEffect="non-scaling-stroke"
                  />
                  {zone.polygon[0] && (
                    <text
                      x={zone.polygon[0].x * 100}
                      y={Math.max(3, zone.polygon[0].y * 100 - 1.5)}
                      fill={colour}
                      fontSize="3.2"
                      fontWeight="600"
                    >
                      {zone.name}
                    </text>
                  )}
                </g>
              );
            })}

            {draft.length > 0 && (
              <>
                <polyline
                  points={polygonPoints(draft)}
                  fill="none"
                  stroke="#fff"
                  strokeWidth="0.4"
                  strokeDasharray="1.5 1"
                  vectorEffect="non-scaling-stroke"
                />
                {draft.map((point, index) => (
                  <circle
                    key={index}
                    cx={point.x * 100}
                    cy={point.y * 100}
                    r="0.9"
                    fill="#fff"
                    stroke="#000"
                    strokeWidth="0.2"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
              </>
            )}
          </svg>
        </div>

        <div className="toolbar">
          <button
            type="button"
            className="btn"
            data-variant="primary"
            onClick={closePolygon}
            disabled={draft.length < MIN_POINTS}
          >
            Close zone ({draft.length})
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setDraft((prev) => prev.slice(0, -1))}
            disabled={!draft.length}
          >
            Undo point
          </button>
          <button type="button" className="btn" onClick={() => setDraft([])} disabled={!draft.length}>
            Discard
          </button>
          <span className="hint">
            {draft.length
              ? `Click to add points, then close the zone. ${MIN_POINTS} minimum.`
              : 'Click on the image to start drawing a zone.'}
          </span>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>Saved zones</h2>
          <span className="count">{zones.length}</span>
        </div>

        {loading ? (
          <div className="empty">Loading…</div>
        ) : zones.length === 0 ? (
          <div className="empty">
            <strong>No zones on this camera</strong>
            With no zones, motion anywhere in frame can trigger detection.
          </div>
        ) : (
          <div className="events">
            {zones.map((zone, index) => (
              <div key={`${zone.name}-${index}`} className="event" style={{ cursor: 'default' }}>
                <span
                  className="event-thumb"
                  style={{
                    background: ZONE_COLOURS[index % ZONE_COLOURS.length],
                    opacity: 0.8,
                    width: 24,
                    height: 24,
                    borderRadius: 6,
                  }}
                  aria-hidden="true"
                />
                {renaming === index ? (
                  <>
                    <input
                      autoFocus
                      maxLength={64}
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') applyRename(index);
                        if (e.key === 'Escape') setRenaming(undefined);
                      }}
                    />
                    <button type="button" className="btn" onClick={() => applyRename(index)}>
                      Rename
                    </button>
                    <button type="button" className="btn" onClick={() => setRenaming(undefined)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <span>
                      <span className="event-label">{zone.name}</span>
                      <span className="event-sub"> {zone.polygon.length} points</span>
                    </span>
                    <span className="row-actions">
                      <select
                        value={appliesTo(zone.labels)}
                        aria-label={`What ${zone.name} applies to`}
                        onChange={(e) => applyAppliesTo(index, e.target.value)}
                      >
                        <option value="all">People and vehicles</option>
                        <option value="person">People only</option>
                        <option value="car">Vehicles only</option>
                      </select>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          setRenaming(index);
                          setNameDraft(zone.name);
                          setError(undefined);
                        }}
                      >
                        Rename
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setZones((prev) => prev.filter((_, i) => i !== index))}
                      >
                        Remove
                      </button>
                    </span>
                  </>
                )}
              </div>
            ))}
          </div>
        )}

        <div className="toolbar">
          <button
            type="button"
            className="btn"
            data-variant="primary"
            onClick={() => void save()}
            disabled={saving}
          >
            {saving ? 'Saving…' : 'Save to config'}
          </button>
          <button type="button" className="btn" onClick={() => void loadZones(cameraId)}>
            Revert
          </button>
          {renames.size > 0 && (
            <span className="hint">
              {renames.size} rename{renames.size === 1 ? '' : 's'} pending. Saving updates past
              events too — but any Home Assistant automation matching the old zone name by text
              will stop firing, and Magpie cannot see those to warn you properly.
            </span>
          )}
          {message && <span className="hint" style={{ color: 'var(--ok)' }}>{message}</span>}
          {error && <span className="hint" style={{ color: 'var(--error)' }}>{error}</span>}
        </div>
      </section>
    </div>
  );
}

function suggestName(existing: Zone[]): string {
  const candidates = ['driveway', 'front door', 'garden', 'path', 'gate', 'garage'];
  const used = new Set(existing.map((z) => z.name.toLowerCase()));
  return candidates.find((c) => !used.has(c)) ?? `zone ${existing.length + 1}`;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}
