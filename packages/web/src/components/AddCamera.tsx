import { useState } from 'react';
import { api, type DiscoveredDevice, type SuggestedCamera } from '../api';

/**
 * Add cameras by asking a device what it has.
 *
 * The flow deliberately has one required field. Type an address, and if the
 * device speaks ONVIF it reports every stream it carries — an NVR reports one
 * per channel, so a single address can yield eight cameras with their
 * substreams already paired to detection. The alternative, which this replaces,
 * is finding each vendor's RTSP path by hand and discovering only later that
 * detection has been running against a 4K stream.
 */
export function AddCamera({ onAdded }: { onAdded: () => void }): JSX.Element {
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  const [busy, setBusy] = useState<'probe' | 'scan' | 'add' | undefined>();
  const [error, setError] = useState<string>();
  const [found, setFound] = useState<SuggestedCamera[]>();
  const [devices, setDevices] = useState<DiscoveredDevice[]>();
  const [scanNote, setScanNote] = useState<string>();
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [added, setAdded] = useState<string[]>([]);

  const probe = async (): Promise<void> => {
    setBusy('probe');
    setError(undefined);
    setFound(undefined);
    try {
      const result = await api.probeOnvif({
        host: host.trim(),
        // Blank means "try the usual ports", which is the point of the
        // feature: one address, no manual research.
        ...(Number(port) ? { port: Number(port) } : {}),
        username: username || undefined,
        password: password || undefined,
      });
      setFound(result.cameras);
      setChosen(new Set(result.cameras.map((c) => c.id)));
      if (!result.cameras.length) {
        setError('The device answered but offered no streams this account can see.');
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const scan = async (): Promise<void> => {
    setBusy('scan');
    setError(undefined);
    try {
      const result = await api.discoverOnvif();
      setDevices(result.devices);
      setScanNote(result.note);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const add = async (): Promise<void> => {
    if (!found) return;
    setBusy('add');
    setError(undefined);
    const done: string[] = [];
    try {
      for (const camera of found) {
        if (!chosen.has(camera.id)) continue;
        await api.addCamera(camera);
        done.push(camera.id);
      }
      setAdded(done);
      setFound(undefined);
      onAdded();
    } catch (err) {
      // Whatever was written before the failure stays written, so say which.
      setError(
        `${(err as Error).message}${done.length ? ` (${done.join(', ')} were added first)` : ''}`,
      );
      setAdded(done);
    } finally {
      setBusy(undefined);
    }
  };

  const toggle = (id: string): void => {
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Add a camera</h2>
        <span className="count">ONVIF</span>
      </div>

      <div className="toolbar">
        <input
          type="text"
          placeholder="192.168.1.50"
          value={host}
          onChange={(e) => setHost(e.target.value)}
          aria-label="Camera or NVR address"
          style={{ minWidth: 150 }}
        />
        <input
          type="text"
          placeholder="port (auto)"
          value={port}
          onChange={(e) => setPort(e.target.value)}
          aria-label="ONVIF port"
          style={{ width: 96 }}
        />
        <input
          type="text"
          placeholder="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          aria-label="Username"
          style={{ width: 130 }}
        />
        <input
          type="password"
          placeholder="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-label="Password"
          style={{ width: 130 }}
        />
        <button
          className="btn"
          data-variant="primary"
          onClick={() => void probe()}
          disabled={!host.trim() || busy !== undefined}
        >
          {busy === 'probe' ? 'Asking…' : 'Find cameras'}
        </button>
        <button className="btn" onClick={() => void scan()} disabled={busy !== undefined}>
          {busy === 'scan' ? 'Listening…' : 'Scan network'}
        </button>
      </div>

      {error && (
        <div className="toolbar">
          <span className="hint" role="alert" style={{ color: 'var(--danger, #e5484d)' }}>
            {error}
          </span>
        </div>
      )}

      {added.length > 0 && (
        <div className="toolbar">
          <span className="hint">
            Added {added.join(', ')}. Restart Magpie to start recording — the pipelines are built
            at startup.
          </span>
        </div>
      )}

      {devices && (
        <div className="toolbar" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
          {devices.length === 0 ? (
            <span className="hint">{scanNote ?? 'Nothing answered.'}</span>
          ) : (
            devices.map((device) => (
              <button
                key={device.xaddr}
                className="btn"
                style={{ textAlign: 'left' }}
                onClick={() => {
                  setHost(device.host);
                  setPort(String(device.port));
                  setDevices(undefined);
                }}
              >
                {device.name ?? device.host} — {device.host}:{device.port}
                {device.hardware ? ` (${device.hardware})` : ''}
              </button>
            ))
          )}
        </div>
      )}

      {found && found.length > 0 && (
        <>
          <div className="events">
            {found.map((camera) => (
              <label key={camera.id} className="event" style={{ cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={chosen.has(camera.id)}
                  onChange={() => toggle(camera.id)}
                  style={{ marginRight: 10 }}
                />
                <div>
                  <div className="event-title">{camera.name}</div>
                  <div className="event-sub">
                    {camera.profiles
                      .map((p) =>
                        p.width && p.height
                          ? `${p.name} ${p.width}×${p.height}${p.fps ? ` @${p.fps}` : ''}`
                          : p.name,
                      )
                      .join(' · ')}
                  </div>
                  <div className="event-sub">
                    records <code>{shortUri(camera.options.main)}</code>
                    {camera.options.sub ? (
                      <>
                        , detects on <code>{shortUri(camera.options.sub)}</code>
                      </>
                    ) : (
                      ' — no substream, so detection runs on the full-size stream'
                    )}
                  </div>
                </div>
              </label>
            ))}
          </div>
          <div className="toolbar">
            <button
              className="btn"
              data-variant="primary"
              onClick={() => void add()}
              disabled={!chosen.size || busy !== undefined}
            >
              {busy === 'add' ? 'Writing…' : `Add ${chosen.size} camera${chosen.size === 1 ? '' : 's'}`}
            </button>
            <span className="hint">
              Credentials go to config.local.yaml, which is never committed; the camera itself goes
              to config.yaml.
            </span>
          </div>
        </>
      )}
    </div>
  );
}

/** The path is the useful half of an RTSP URL on screen. */
function shortUri(uri: string): string {
  try {
    const url = new URL(uri);
    return url.pathname + url.search;
  } catch {
    return uri;
  }
}
