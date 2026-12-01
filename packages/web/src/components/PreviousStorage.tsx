import { useEffect, useState } from 'react';
import { api, type PreviousStorage as Report } from '../api';

/**
 * Footage left behind when the data directory moved.
 *
 * Only appears when there is some: a panel offering to delete things is not
 * one to have sitting on screen the rest of the time. The server decides what
 * the target is — this cannot name a path — so the worst a mistaken click can
 * do is remove the directory the server itself recorded as its previous one.
 */
export function PreviousStorage(): JSX.Element | null {
  const [report, setReport] = useState<Report>();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let alive = true;
    void api
      .previousStorage()
      .then((r) => alive && setReport(r))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  if (!report?.present || done) {
    return done ? (
      <section className="panel">
        <div className="panel-head">
          <h2>Previous storage</h2>
        </div>
        <div className="toolbar">
          <span className="hint">{done}</span>
        </div>
      </section>
    ) : null;
  }

  const remove = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.cleanupPreviousStorage(report.path);
      setDone(
        `Removed ${result.path} — ${formatBytes(result.bytes)} freed. ` +
          'Your storage page will catch up shortly.',
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  const blocked = report.unexpected.length > 0;

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Previous storage</h2>
        <span className="count">{formatBytes(report.bytes)}</span>
      </div>

      <div className="toolbar" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
        <span className="hint">
          Footage is now written elsewhere, and <code>{report.path}</code> still holds{' '}
          {formatBytes(report.bytes)} that nothing will ever read or clean up — retention only
          looks at the directory in use.
        </span>

        {blocked ? (
          <span className="hint">
            It also holds files Magpie did not create ({report.unexpected.slice(0, 4).join(', ')}
            {report.unexpected.length > 4 ? ', …' : ''}), so it will not be removed from here.
            Delete it yourself if you are sure.
          </span>
        ) : (
          <span className="hint">
            Removing it deletes {report.entries.join(', ')} and cannot be undone. The clips of any
            events recorded before the move go with it.
          </span>
        )}

        {error && <span className="hint">{error}</span>}
      </div>

      {!blocked && (
        <div className="toolbar">
          {confirming ? (
            <>
              <button
                className="btn"
                data-variant="primary"
                onClick={() => void remove()}
                disabled={busy}
              >
                {busy ? 'Removing…' : `Yes, delete ${formatBytes(report.bytes)}`}
              </button>
              <button className="btn" onClick={() => setConfirming(false)} disabled={busy}>
                Keep it
              </button>
            </>
          ) : (
            <button className="btn" onClick={() => setConfirming(true)}>
              Remove old footage
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} kB`;
}
