import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, apiUrl, relativeTime, type CameraSummary, type DetectionEvent } from '../api';
import { LiveStream } from './LiveStream';

interface Props {
  camera: CameraSummary;
  /** Events currently open on this camera, for the bounding-box overlay. */
  liveEvents: DetectionEvent[];
  /** Live MJPEG is heavy; a grid of many cameras can fall back to stills. */
  live: boolean;
}

/** How often to refresh the still image when not streaming. */
const STILL_INTERVAL_MS = 5_000;

/**
 * One camera tile: picture, status, and any detections drawn over it.
 *
 * The MJPEG stream is mounted only while `live` is true and the camera is
 * online. Each open stream costs a JPEG encode per frame on the server, so
 * leaving twelve of them running because a tab is open in the background is
 * exactly the kind of waste worth avoiding.
 */
export function CameraCard({ camera, liveEvents, live }: Props): JSX.Element {
  const [stillTick, setStillTick] = useState(0);
  const [failed, setFailed] = useState(false);
  const online = camera.status === 'online';

  // Remount the <img> when switching modes so the browser drops the previous
  // connection rather than holding a dead MJPEG socket open.
  const [liveFailed, setLiveFailed] = useState(false);
  const streamKey = `${camera.id}-${live ? 'live' : 'still'}`;

  useEffect(() => {
    if ((live && !liveFailed) || !online) return;
    const timer = setInterval(() => setStillTick((n) => n + 1), STILL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [live, liveFailed, online]);

  useEffect(() => {
    setFailed(false);
  }, [streamKey, stillTick]);

  // A live view that cannot run falls back to stills rather than to a
  // placeholder: a picture every few seconds beats "no picture available".
  const handleLiveFallback = useCallback(() => setLiveFailed(true), []);
  const showLive = live && online && !liveFailed;

  // Stills, whenever the live view is not running — which includes the case
  // where it tried and failed. This used to test `live` instead of `showLive`,
  // so a browser that could not read the stream got no still either: the card
  // said the camera was online and showed nothing at all, which is how it
  // looked in the Home Assistant app on a phone.
  const src = useMemo(() => {
    if (!online || showLive) return undefined;
    return apiUrl(`/api/cameras/${camera.id}/snapshot.jpg?t=${stillTick}`);
  }, [camera.id, showLive, online, stillTick]);

  const statusTone =
    camera.status === 'online' ? 'ok' : camera.status === 'error' ? 'error' : undefined;

  return (
    <article className="camera" data-motion={camera.motion ? 'true' : 'false'}>
      <div className="camera-video">
        {showLive ? (
          <>
            <LiveStream
              cameraId={camera.id}
              alt={`${camera.name} live view`}
              onFallback={handleLiveFallback}
            />
            <DetectionOverlay events={liveEvents} />
          </>
        ) : src && !failed ? (
          <>
            <img
              key={streamKey}
              src={src}
              alt={`${camera.name} view`}
              onError={() => setFailed(true)}
            />
            <DetectionOverlay events={liveEvents} />
          </>
        ) : (
          <div className="camera-placeholder">
            <CameraOffIcon />
            <span>
              {/* Never the bare status. A card showing nothing with the word
                  "online" in the middle of it says the opposite of what the
                  viewer can see, and that is what a phone showed when the
                  live view could not run and no still was offered either. */}
              {camera.status === 'starting'
                ? 'connecting to camera…'
                : failed
                  ? 'no picture available'
                  : camera.status === 'online'
                    ? 'waiting for a picture…'
                    : (camera.message ?? camera.status)}
            </span>
          </div>
        )}
      </div>

      <div className="camera-bar">
        <span className="camera-name">{camera.name}</span>
        {camera.motion && (
          <span className="badge" data-tone="motion">
            Motion
          </span>
        )}
        {statusTone === 'error' && (
          <span className="badge" data-tone="error">
            Error
          </span>
        )}
        <span className="camera-meta">
          {camera.zones?.length ? (
            <span title={camera.zones.join(', ')}>
              {camera.zones.length} zone{camera.zones.length === 1 ? '' : 's'}
            </span>
          ) : null}
          {camera.lastFrameAt ? <span>{relativeTime(camera.lastFrameAt)}</span> : null}
        </span>
      </div>
    </article>
  );
}

/** Draw detection boxes in normalised coordinates over the picture. */
function DetectionOverlay({ events }: { events: DetectionEvent[] }): JSX.Element | null {
  const boxed = events.filter((event) => event.box);
  if (!boxed.length) return null;

  return (
    <div className="overlay">
      {boxed.map((event) => {
        const box = event.box!;
        return (
          <div
            key={event.id}
            className="overlay-box"
            style={{
              left: `${box.x * 100}%`,
              top: `${box.y * 100}%`,
              width: `${box.width * 100}%`,
              height: `${box.height * 100}%`,
            }}
          >
            <span className="overlay-label">
              {event.label} {Math.round(event.topScore * 100)}%
            </span>
          </div>
        );
      })}
    </div>
  );
}

function CameraOffIcon(): JSX.Element {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M2 2l20 20" strokeLinecap="round" />
      <path d="M15 11v-1a2 2 0 0 0-2-2H6.5" strokeLinecap="round" />
      <path d="M3.2 8.2A2 2 0 0 0 3 9v5a2 2 0 0 0 2 2h8" strokeLinecap="round" />
      <path d="M21 8.5l-4 2.5 4 2.5v-5z" strokeLinejoin="round" />
    </svg>
  );
}

/** Keep a ref to the latest value without re-rendering on change. */
export function useLatest<T>(value: T): { current: T } {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}
