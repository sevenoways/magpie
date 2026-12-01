import { useState } from 'react';
import { api, relativeTime, type UpdateCheck as UpdateCheckResult } from '../api';

/**
 * Check whether a newer Magpie has been published.
 *
 * Nothing happens until the button is pressed. Magpie's claim is that it keeps
 * to itself, and a background update check would quietly make that untrue, so
 * this is the one place in the dashboard that talks to anything outside the
 * house — on purpose, once, when asked.
 *
 * It only tells you. Installing the new version is Home Assistant's job, and
 * doing it from here would mean asking the Supervisor for permission to update
 * the thing it is supervising, which is a lot of authority for a camera
 * recorder to hold.
 */
export function UpdateCheck({ current }: { current?: string }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<UpdateCheckResult>();
  const [failed, setFailed] = useState<string>();

  const check = async (): Promise<void> => {
    setBusy(true);
    setFailed(undefined);
    try {
      setResult(await api.checkForUpdate());
    } catch (err) {
      setFailed((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Version</h2>
        <span className="count">{current ?? '—'}</span>
      </div>

      <div className="toolbar">
        <button className="btn" onClick={() => void check()} disabled={busy}>
          {busy ? 'Checking…' : 'Check for updates'}
        </button>

        {!result && !failed && (
          <span className="hint">
            Contacts GitHub once, only when you press it. Magpie never checks on its own.
          </span>
        )}

        {failed && <span className="hint">Could not check: {failed}</span>}

        {result?.enabled === false && (
          <span className="hint">
            Update checking is switched off in <code>config.yaml</code>.
          </span>
        )}

        {result?.error && (
          <span className="hint">
            Could not reach the update source: {result.error}. Nothing is wrong with Magpie
            itself.
          </span>
        )}

        {result?.latest && !result.updateAvailable && (
          <span className="hint">
            Up to date — {result.latest} is the newest published version
            {result.checkedAt ? `, checked ${relativeTime(result.checkedAt)}` : ''}.
          </span>
        )}

        {result?.updateAvailable && (
          <span className="hint">
            <strong>{result.latest} is available</strong>, and you have {result.current}.
          </span>
        )}
      </div>

      {result?.updateAvailable && (
        <div className="toolbar" style={{ borderTop: 0, paddingTop: 0 }}>
          <span className="hint">
            Install it from Home Assistant: <strong>Settings → Apps → Magpie NVR → Update</strong>.
            If no update is offered there, the Supervisor is still holding an older copy of the
            repository — <strong>Settings → System → Updates</strong> and its refresh button force
            it to look again.
          </span>
        </div>
      )}
    </section>
  );
}
