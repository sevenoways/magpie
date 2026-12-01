import { useState } from 'react';
import { api, type CameraSummary } from '../api';

/**
 * The cameras in the configuration, and a way to remove one.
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
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [removed, setRemoved] = useState<string[]>([]);

  if (!cameras.length && !removed.length) return null;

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
              <div className="event-title">{camera.name}</div>
              <div className="event-sub">
                <code>{camera.id}</code> · {camera.status}
                {removed.includes(camera.id) ? ' · removed, restart to apply' : ''}
              </div>
            </div>
            {confirming === camera.id ? (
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
              <button
                className="btn"
                onClick={() => setConfirming(camera.id)}
                disabled={removed.includes(camera.id)}
              >
                Remove
              </button>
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
            Removing edits config.yaml and config.local.yaml. Footage is never deleted here.
          </span>
        )}
      </div>
    </section>
  );
}
