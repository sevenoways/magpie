import { useMemo, useState } from 'react';
import { api, formatClock, useLiveFeed, usePolled, type CameraSummary } from './api';
import { CameraCard } from './components/CameraCard';
import { EventReview } from './components/EventReview';
import { ZoneEditor } from './components/ZoneEditor';
import { AddCamera } from './components/AddCamera';
import { UpdateCheck } from './components/UpdateCheck';
import { ConfiguredCameras } from './components/ConfiguredCameras';
import { PreviousStorage } from './components/PreviousStorage';
import { People } from './components/People';
import { Plates } from './components/Plates';

/** How long an open event may go without an update before the live overlay
 *  stops believing in it. Longer than any real object lingers in frame,
 *  shorter than anyone would stare at a stale box wondering what it is. */
const STALE_EVENT_MS = 5 * 60_000;

type Tab = 'live' | 'events' | 'zones' | 'people' | 'plates' | 'system';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'live', label: 'Live' },
  { id: 'events', label: 'Events' },
  { id: 'zones', label: 'Zones' },
  { id: 'people', label: 'People' },
  { id: 'plates', label: 'Plates' },
  { id: 'system', label: 'System' },
];

export function App(): JSX.Element {
  const [tab, setTab] = useState<Tab>('live');
  const live = useLiveFeed();
  // Status is polled as well as pushed: the WebSocket carries changes, but a
  // page opened mid-session needs the current frame counts and plugin list,
  // and polling is also how we notice the server has gone away entirely.
  const { data: status, error: statusError, reload: reloadStatus } = usePolled(
    () => api.status(),
    5_000,
  );

  // The socket's partial updates are layered over the polled snapshot, so the
  // motion pip reacts instantly while the counters stay accurate.
  const cameras = useMemo<CameraSummary[]>(() => {
    const base = status?.cameras ?? [];
    if (!live.cameras.size) return base;
    return base.map((camera) => ({ ...camera, ...live.cameras.get(camera.id) }));
  }, [status, live.cameras]);

  const openEventsByCamera = useMemo(() => {
    const map = new Map<string, typeof live.events>();
    for (const event of live.events) {
      // Only events still running belong on the live overlay.
      if (event.endedAt) continue;
      // And an event is only still running if it is recent. A server that was
      // stopped mid-event leaves one open in the database, and without this
      // the dashboard draws a box for something that happened half an hour ago
      // and calls it live — which is worse than showing nothing, because it
      // looks exactly like a real detection.
      if (Date.now() - event.startedAt > STALE_EVENT_MS) continue;
      const list = map.get(event.cameraId);
      if (list) list.push(event);
      else map.set(event.cameraId, [event]);
    }
    return map;
  }, [live.events]);

  const detectorPresent = !!status?.devices.some((d) => d.interfaces.includes('ObjectDetector'));

  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">
          <ShieldIcon />
          Magpie
        </span>
        <nav className="tabs">
          {TABS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className="tab"
              aria-current={tab === id ? 'page' : undefined}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="topbar-right">
          {status && (
            <span>
              {cameras.filter((c) => c.status === 'online').length}/{cameras.length} online
            </span>
          )}
          <span className="pip" data-live={live.connected}>
            {live.connected ? 'live' : 'reconnecting'}
          </span>
        </div>
      </header>

      <main>
        {statusError && (
          <div className="banner" data-tone="error">
            <span>
              Cannot reach the Magpie server. Is it running? Start it with{' '}
              <code>npm run dev</code>.
            </span>
          </div>
        )}

        {status && !detectorPresent && (
          <div className="banner">
            <span>
              No object detector is loaded, so events will not be created from motion.
              Add a model to <code>models/</code> — see <code>node scripts/fetch-model.mjs --help</code>.
            </span>
          </div>
        )}

        {tab === 'live' && (
          <>
            {cameras.length === 0 ? (
              <div className="stack">
                <AddCamera onAdded={reloadStatus} />
                <div className="panel">
                  <div className="empty">
                    <strong>No cameras yet</strong>
                    Give an address above, or add one by hand to{' '}
                    <code>{status?.configFile ?? 'config/config.yaml'}</code> and restart.
                  </div>
                </div>
              </div>
            ) : (
              <div className="grid">
                {cameras.map((camera) => (
                  <CameraCard
                    key={camera.id}
                    camera={camera}
                    liveEvents={openEventsByCamera.get(camera.id) ?? []}
                    live
                  />
                ))}
              </div>
            )}
          </>
        )}

        {tab === 'events' && (
          <EventReview events={live.events} cameras={cameras} onDeleted={live.forget} />
        )}

        {tab === 'zones' && <ZoneEditor cameras={cameras} />}

        {tab === 'people' && <People />}
        {tab === 'plates' && <Plates />}

        {tab === 'system' && (
          <div className="stack">
            <PreviousStorage />
            <UpdateCheck current={status?.version} />
            <AddCamera onAdded={reloadStatus} />
            <ConfiguredCameras cameras={cameras} onChanged={reloadStatus} />
            <section className="panel">
              <div className="panel-head">
                <h2>Server</h2>
              </div>
              <dl className="kv">
                <dt>Version</dt>
                <dd>{status?.version ?? '—'}</dd>
                <dt>Uptime</dt>
                <dd>{status ? formatUptime(status.uptimeSeconds) : '—'}</dd>
                <dt>Events stored</dt>
                <dd>{status?.store.events ?? '—'}</dd>
                <dt>Plugins</dt>
                <dd>{status?.plugins.join(', ') || 'none loaded'}</dd>
              </dl>
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>Devices</h2>
                <span className="count">{status?.devices.length ?? 0}</span>
              </div>
              {status?.devices.length ? (
                <div className="events">
                  {status.devices.map((device) => (
                    <div key={device.id} className="event" style={{ cursor: 'default', gridTemplateColumns: '1fr auto' }}>
                      <span>
                        <span className="event-label">{device.name}</span>
                        <span className="event-sub">
                          {' '}
                          {device.id} · {device.pluginId ?? 'unknown plugin'}
                        </span>
                      </span>
                      <span className="camera-meta">
                        {device.interfaces.map((iface) => (
                          <span key={iface} className="badge">
                            {iface}
                          </span>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="empty">No devices registered.</div>
              )}
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>Pipeline</h2>
              </div>
              {cameras.length ? (
                <div className="events">
                  {cameras.map((camera) => (
                    <div key={camera.id} className="event" style={{ cursor: 'default', gridTemplateColumns: '1fr auto' }}>
                      <span>
                        <span className="event-label">{camera.name}</span>
                        <span className="event-sub"> {camera.status}{camera.message ? ` — ${camera.message}` : ''}</span>
                      </span>
                      <span className="camera-meta">
                        <span title="frames decoded">{camera.framesReceived} frames</span>
                        <span title="inferences run">{camera.detectionsRun} detections</span>
                        {/* Dropped frames are the honest signal that the
                            detector cannot keep up with detect.maxFps. */}
                        {camera.framesDropped > 0 && (
                          <span className="badge" data-tone="motion" title="frames skipped because inference was busy">
                            {camera.framesDropped} dropped
                          </span>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="empty">No cameras running.</div>
              )}
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>Log</h2>
                <span className="count">{live.logs.length}</span>
              </div>
              {live.logs.length ? (
                <div className="log">
                  {live.logs.map((line, index) => (
                    <div key={`${line.at}-${index}`} className="log-line" data-level={line.level}>
                      <span className="log-time">{formatClock(line.at)}</span>
                      <span className="log-scope">{line.scope}</span>
                      <span className="log-msg">{line.message}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="empty">Waiting for log output…</div>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function ShieldIcon(): JSX.Element {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M12 3l7 3v5.5c0 4.3-2.9 8.1-7 9.5-4.1-1.4-7-5.2-7-9.5V6l7-3z" strokeLinejoin="round" />
      <circle cx="12" cy="11.5" r="2.4" />
    </svg>
  );
}
