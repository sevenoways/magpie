import { useCallback, useEffect, useState } from 'react';

import { api, type KnownPlate, type PlatesResponse } from '../api';

/**
 * The plates Magpie has read, and what they are called.
 *
 * Deliberately not a gallery of pictures like People: a plate is already
 * text, and the useful question is not "who is this" but "how often has
 * this turned up". A plate read once at 41% is usually a misread of one
 * read forty times, and the count is what says so.
 */
function note(plate: KnownPlate): string {
  const pct = Math.round(plate.bestScore * 100);
  const times = `${plate.count} sighting${plate.count === 1 ? '' : 's'}`;
  if (plate.count === 1) return `${times} · worth waiting for a second`;
  if (pct < 55) return `${times} · never read clearly, may be a misread`;
  return `${times} · best read ${pct}%`;
}

function relative(at: number): string {
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 90) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

export function Plates(): JSX.Element {
  const [data, setData] = useState<PlatesResponse | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [editing, setEditing] = useState<string | undefined>();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.plates());
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (plate: KnownPlate): Promise<void> => {
    // An unchanged name is a cancel, not a write: the same rule the camera
    // rename uses, so Enter on an untouched field does nothing surprising.
    if (draft.trim() === (plate.name ?? '')) {
      setEditing(undefined);
      return;
    }
    setBusy(true);
    try {
      await api.namePlate(plate.text, draft);
      setEditing(undefined);
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const forget = async (plate: KnownPlate): Promise<void> => {
    setBusy(true);
    try {
      await api.forgetPlate(plate.text);
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (error) {
    return (
      <div className="panel">
        <div className="panel-head">
          <h2>Plates</h2>
        </div>
        <div className="empty">
          <strong>Could not load plates</strong>
          {error}
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="panel">
        <div className="panel-head">
          <h2>Plates</h2>
        </div>
        <div className="empty">Loading…</div>
      </div>
    );
  }

  if (!data.enabled) {
    return (
      <div className="panel">
        <div className="panel-head">
          <h2>Plates</h2>
        </div>
        <div className="empty">
          <strong>Plate reading is off</strong>
          Turn on Plate reading in the add-on configuration, and Magpie will read the
          plate on every vehicle its cameras report.
        </div>
      </div>
    );
  }

  const named = data.plates.filter((p) => p.name);
  const unnamed = data.plates.filter((p) => !p.name);

  const row = (plate: KnownPlate): JSX.Element => (
    <div key={plate.text} className="event plate-event" style={{ cursor: 'default' }}>
      <span className="plate-chip">{plate.text}</span>
      {editing === plate.text ? (
        <>
          <input
            autoFocus
            maxLength={64}
            value={draft}
            disabled={busy}
            placeholder="Our car"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void save(plate);
              if (e.key === 'Escape') setEditing(undefined);
            }}
          />
          <span className="row-actions">
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => void save(plate)}>
              Save
            </button>
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => setEditing(undefined)}>
              Cancel
            </button>
          </span>
        </>
      ) : (
        <>
          <span>
            <span className="event-label">{plate.name ?? 'Not named'}</span>
            <span className="event-sub">
              {' '}
              {note(plate)} · {relative(plate.lastSeen)}
            </span>
          </span>
          <span className="row-actions">
            <button
              type="button"
              className="btn btn-small"
              disabled={busy}
              onClick={() => {
                setEditing(plate.text);
                setDraft(plate.name ?? '');
              }}
            >
              {plate.name ? 'Rename' : 'Name'}
            </button>
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => void forget(plate)}>
              Forget
            </button>
          </span>
        </>
      )}
    </div>
  );

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-head">
          <h2>Named</h2>
          <span className="count">{named.length}</span>
        </div>
        {named.length === 0 ? (
          <div className="empty">
            <strong>Nothing named yet</strong>
            A plate is an exact string, not a likeness — one misread character and a
            named car reads as unknown. Worth naming one only once you have seen it read
            the same way more than once.
          </div>
        ) : (
          <div className="events">{named.map(row)}</div>
        )}
      </div>

      <div className="panel">
        <div className="panel-head">
          <h2>Seen, not named</h2>
          <span className="count">{unnamed.length}</span>
        </div>
        {unnamed.length === 0 ? (
          <div className="empty">
            <strong>No plates read yet</strong>
            They appear here the first time a vehicle comes past the camera.
          </div>
        ) : (
          <div className="events">{unnamed.map(row)}</div>
        )}
      </div>

      <p className="hint">
        Naming a plate reaches backwards as well as forwards: every past arrival of that
        plate is relabelled too, and Home Assistant reads out the name instead of the
        characters. Forgetting one withdraws the name everywhere.
      </p>
    </div>
  );
}
