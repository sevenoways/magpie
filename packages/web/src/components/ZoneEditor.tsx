import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type CameraSummary, type Point, type Zone } from '../api';

interface Props {
  cameras: CameraSummary[];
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
      await api.saveZones(cameraId, zones);
      setMessage(`Saved ${zones.length} zone${zones.length === 1 ? '' : 's'} to config.yaml`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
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
                <span>
                  <span className="event-label">{zone.name}</span>
                  <span className="event-sub"> {zone.polygon.length} points</span>
                </span>
                <button
                  type="button"
                  className="btn"
                  onClick={() => setZones((prev) => prev.filter((_, i) => i !== index))}
                >
                  Remove
                </button>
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
