import { useState } from 'react';
import { api, type CameraSummary } from '../api';

/**
 * The cameras in the configuration, with a way to rename or remove one.
 *
 * Renaming changes the label only. The id below it stays, and is shown
 * precisely so it is obvious that it is not what changed: it is the snapshot
 * folder, the MQTT topic and the key on every event ever stored, and renaming
 * it would orphan all three.
 *
 * Removal is two clicks rather than a confirmation dialog: a dialog inside an
 * ingress frame is awkward, and "Remove" turning into "Really?" is as hard to
 * do by accident while being obvious about what the second click does.
 *
 * Footage is deliberately left alone. Deleting recordings because a camera
 * entry was removed would be a nasty surprise, and retention clears them on
 * its own schedule anyway.
 */
export function ConfiguredCameras({
  cameras,
  onChanged,
}: {
  cameras: CameraSummary[];
  onChanged: () => void;
}): JSX.Element | null {
  const [confirming, setConfirming] = useState<string>();
  const [editing, setEditing] = useState<string>();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [removed, setRemoved] = useState<string[]>([]);

  if (!cameras.length && !removed.length) return null;

  const rename = async (id: string): Promise<void> => {
    const name = draft.trim();
    // An unchanged name is a cancel, not a write: no point rewriting the
    // config file and re-announcing every entity to say the same thing.
    if (!name || name === cameras.find((c) => c.id === id)?.name) {
      setEditing(undefined);
      return;
    }
    setBusy(id);
    setError(undefined);
    try {
      await api.renameCamera(id, name);
      setEditing(undefined);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const remove = async (id: string): Promise<void> => {
    setBusy(id);
    setError(undefined);
    try {
      await api.removeCamera(id);
      setRemoved((prev) => [...prev, id]);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
      setConfirming(undefined);
    }
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Configured cameras</h2>
        <span className="count">{cameras.length}</span>
      </div>

      <div className="events">
        {cameras.map((camera) => (
          <div key={camera.id} className="event">
            <div style={{ flex: 1 }}>
              {editing === camera.id ? (
                <input
                  className="input"
                  value={draft}
                  autoFocus
                  maxLength={64}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void rename(camera.id);
                    if (e.key === 'Escape') setEditing(undefined);
                  }}
                  aria-label={`Name for ${camera.id}`}
                />
              ) : (
                <div className="event-title">{camera.name}</div>
              )}
              <div className="event-sub">
                <code>{camera.id}</code> · {camera.status}
                {removed.includes(camera.id) ? ' · removed, restart to apply' : ''}
              </div>
            </div>
            {editing === camera.id ? (
              <>
                <button
                  className="btn"
                  data-variant="primary"
                  onClick={() => void rename(camera.id)}
                  disabled={busy !== undefined}
                >
                  {busy === camera.id ? 'Saving…' : 'Save'}
                </button>
                <button className="btn" onClick={() => setEditing(undefined)}>
                  Cancel
                </button>
              </>
            ) : confirming === camera.id ? (
              <>
                <button
                  className="btn"
                  data-variant="primary"
                  onClick={() => void remove(camera.id)}
                  disabled={busy !== undefined}
                >
                  {busy === camera.id ? 'Removing…' : 'Really remove'}
                </button>
                <button className="btn" onClick={() => setConfirming(undefined)}>
                  Keep
                </button>
              </>
            ) : (
              <>
                <button
                  className="btn"
                  onClick={() => {
                    setDraft(camera.name);
                    setEditing(camera.id);
                  }}
                  disabled={removed.includes(camera.id)}
                >
                  Rename
                </button>
                <button
                  className="btn"
                  onClick={() => setConfirming(camera.id)}
                  disabled={removed.includes(camera.id)}
                >
                  Remove
                </button>
              </>
            )}
          </div>
        ))}
      </div>

      <div className="toolbar">
        {error ? (
          <span className="hint">{error}</span>
        ) : removed.length ? (
          <span className="hint">
            Removed {removed.join(', ')} from the configuration. Restart Magpie to stop them —
            their recordings are left where they are.
          </span>
        ) : (
          <span className="hint">
            Renaming takes effect at once, here and in Home Assistant. Removing edits
            config.yaml and config.local.yaml; footage is never deleted here.
          </span>
        )}
      </div>
    </section>
  );
}
