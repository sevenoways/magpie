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
function confidenceNote(plate: KnownPlate): string {
  const pct = Math.round(plate.bestScore * 100);
  if (plate.count >= 5 && pct >= 70) return 'read often and clearly';
  if (plate.count === 1) return 'seen once — worth waiting for a second';
  if (pct < 55) return 'never read clearly — may be a misread';
  return `${plate.count} sightings`;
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

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading plates…</p>;

  if (!data.enabled) {
    return (
      <div className="panel">
        <h2>Plates</h2>
        <p className="muted">
          Plate reading is off. Turn on <strong>Plate reading</strong> in the add-on
          configuration, and Magpie will read the plate on every vehicle its cameras
          report.
        </p>
      </div>
    );
  }

  const named = data.plates.filter((p) => p.name);
  const unnamed = data.plates.filter((p) => !p.name);

  const row = (plate: KnownPlate): JSX.Element => (
    <li key={plate.text} className="plate-row">
      <span className="plate-text">{plate.text}</span>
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
          <button type="button" disabled={busy} onClick={() => void save(plate)}>
            Save
          </button>
          <button type="button" disabled={busy} onClick={() => setEditing(undefined)}>
            Cancel
          </button>
        </>
      ) : (
        <>
          {plate.name && <span className="badge badge-plate">{plate.name}</span>}
          <span className="muted plate-note">{confidenceNote(plate)}</span>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setEditing(plate.text);
              setDraft(plate.name ?? '');
            }}
          >
            {plate.name ? 'Rename' : 'Name'}
          </button>
          <button type="button" disabled={busy} onClick={() => void forget(plate)}>
            Forget
          </button>
        </>
      )}
    </li>
  );

  return (
    <div className="panel">
      <h2>Plates</h2>
      <p className="muted">
        Naming a plate reaches backwards as well as forwards: every past arrival of that
        plate is relabelled too. Forgetting one withdraws the name everywhere.
      </p>

      <h3>Named ({named.length})</h3>
      {named.length === 0 ? (
        <p className="muted">
          Nothing named yet. A plate is an exact string, not a likeness — one misread
          character and a named car reads as unknown, so it is worth naming a plate only
          once you have seen it read the same way more than once.
        </p>
      ) : (
        <ul className="plate-list">{named.map(row)}</ul>
      )}

      <h3>Seen, not named ({unnamed.length})</h3>
      {unnamed.length === 0 ? (
        <p className="muted">
          No plates read yet. They appear here the first time a vehicle comes past.
        </p>
      ) : (
        <ul className="plate-list">{unnamed.map(row)}</ul>
      )}
    </div>
  );
}
