import { useMemo, useState } from 'react';
import {
  api,
  formatClock,
  relativeTime,
  type CameraSummary,
  type DetectionEvent,
} from '../api';

interface Props {
  events: DetectionEvent[];
  cameras: CameraSummary[];
  /** Called once the server has deleted an event, so the list it came from
   *  stops showing it. */
  onDeleted?: (eventId: string) => void;
}

/**
 * Event review: a filterable list, with the selected event's still beside it.
 *
 * Modelled on how you actually use an NVR after something happens — you do not
 * scrub twelve hours of footage, you look at the handful of moments the system
 * flagged and watch those. The list is the primary interface; continuous
 * footage is the fallback, not the default.
 */
export function EventReview({ events, cameras, onDeleted }: Props): JSX.Element {
  const [cameraFilter, setCameraFilter] = useState('');
  const [labelFilter, setLabelFilter] = useState('');
  const [selectedId, setSelectedId] = useState<string>();
  const [deleting, setDeleting] = useState<string>();
  const [error, setError] = useState<string>();

  const labels = useMemo(
    () => [...new Set(events.map((e) => e.label))].sort(),
    [events],
  );

  const filtered = useMemo(
    () =>
      events.filter(
        (event) =>
          (!cameraFilter || event.cameraId === cameraFilter) &&
          (!labelFilter || event.label === labelFilter),
      ),
    [events, cameraFilter, labelFilter],
  );

  // Fall back to the newest event rather than showing an empty pane, and
  // recover gracefully if the selected event scrolls out of the live window.
  const selected = filtered.find((e) => e.id === selectedId) ?? filtered[0];

  const cameraName = (id: string): string => cameras.find((c) => c.id === id)?.name ?? id;

  const remove = async (eventId: string): Promise<void> => {
    setDeleting(eventId);
    setError(undefined);
    try {
      await api.deleteEvent(eventId);
      onDeleted?.(eventId);
      if (selectedId === eventId) setSelectedId(undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setDeleting(undefined);
    }
  };

  return (
    <div className="split">
      <section className="panel">
        <div className="panel-head">
          <h2>Events</h2>
          <span className="count">{filtered.length}</span>
          <div className="filters">
            <select
              value={cameraFilter}
              onChange={(e) => setCameraFilter(e.target.value)}
              aria-label="Filter by camera"
            >
              <option value="">All cameras</option>
              {cameras.map((camera) => (
                <option key={camera.id} value={camera.id}>
                  {camera.name}
                </option>
              ))}
            </select>
            <select
              value={labelFilter}
              onChange={(e) => setLabelFilter(e.target.value)}
              aria-label="Filter by object"
            >
              <option value="">Anything</option>
              {labels.map((label) => (
                <option key={label} value={label}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="empty">
            <strong>No events yet</strong>
            Events appear here once an object is detected in a watched zone.
          </div>
        ) : (
          <div className="events">
            {filtered.map((event) => (
              <button
                key={event.id}
                type="button"
                className="event"
                aria-selected={selected?.id === event.id}
                onClick={() => setSelectedId(event.id)}
              >
                {event.hasSnapshot ? (
                  <img
                    className="event-thumb"
                    src={api.eventSnapshotUrl(event.id)}
                    alt=""
                    loading="lazy"
                  />
                ) : (
                  <span className="event-thumb" aria-hidden="true" />
                )}
                <span>
                  <span className="event-title">
                    <span className="event-label">{event.label}</span>
                    <span className="score">{Math.round(event.topScore * 100)}%</span>
                    {event.zones.map((zone) => (
                      <span key={zone} className="badge">
                        {zone}
                      </span>
                    ))}
                    {/* The name, where there is one. Reading a list of
                        "Person 91%" tells you the camera worked; it does not
                        tell you whether to get up. */}
                    {/* One badge each. Three people walked up this drive on
                        1 January 2027 and the row could only ever have said
                        one name, which is a row that quietly misreports who
                        was at the door. */}
                    {(event.personNames?.length
                      ? event.personNames
                      : event.personName
                        ? [{ name: event.personName, score: event.personScore }]
                        : []
                    ).map((person) => (
                      <span key={person.name} className="badge badge-person">
                        {person.name}
                        {person.score === undefined
                          ? ''
                          : ` ${Math.round(person.score * 100)}%`}
                      </span>
                    ))}
                    {/* The plate, on the same reasoning as the name above:
                        "Car 88%" says the camera worked, "Our car" says
                        whether to look up. The characters show when nobody
                        has named it, because that is the thing you would
                        name. */}
                    {event.plateText && (
                      <span className="badge badge-plate">
                        {event.plateName ?? event.plateText}
                      </span>
                    )}
                  </span>
                  <span className="event-sub">
                    {cameraName(event.cameraId)} · {relativeTime(event.startedAt)}
                    {event.endedAt
                      ? ` · ${Math.max(1, Math.round((event.endedAt - event.startedAt) / 1000))}s`
                      : ' · ongoing'}
                  </span>
                </span>
                <span className="camera-meta">
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* review-detail, so a narrow screen can put this above the list: see
          styles.css. Below 1040px the two columns stack, and a preview that
          renders after forty-seven events is a preview nobody will find. */}
      <section className="panel review-detail">
        <div className="panel-head">
          <h2>{selected ? `${selected.label} on ${cameraName(selected.cameraId)}` : 'Nothing selected'}</h2>
        </div>

        {!selected ? (
          <div className="empty">Select an event to review it.</div>
        ) : (
          <>
            {selected.hasSnapshot ? (
              <img className="player" src={api.eventSnapshotUrl(selected.id)} alt="" />
            ) : (
              <div className="empty">
                <strong>No picture for this event</strong>
                A still is saved as the event opens. Your NVR holds the footage.
              </div>
            )}

            <dl className="kv">
              <dt>Started</dt>
              <dd>{formatClock(selected.startedAt)}</dd>
              <dt>Ended</dt>
              <dd>{selected.endedAt ? formatClock(selected.endedAt) : 'ongoing'}</dd>
              <dt>Confidence</dt>
              <dd>{(selected.topScore * 100).toFixed(1)}%</dd>
              <dt>Zones</dt>
              <dd>{selected.zones.length ? selected.zones.join(', ') : 'none'}</dd>
              {selected.personName && (
                <>
                  <dt>Recognised</dt>
                  <dd>
                    {(selected.personNames?.length
                      ? selected.personNames
                      : [{ name: selected.personName, score: selected.personScore }]
                    )
                      .map(
                        (person) =>
                          person.name +
                          (person.score === undefined
                            ? ''
                            : ` · ${(person.score * 100).toFixed(0)}% match`),
                      )
                      .join(', ')}
                  </dd>
                </>
              )}
              {selected.plateText && (
                <>
                  <dt>Plate</dt>
                  <dd>
                    {selected.plateName ? `${selected.plateName} · ` : ''}
                    <span style={{ fontFamily: 'var(--mono)' }}>{selected.plateText}</span>
                    {selected.plateScore === undefined
                      ? ''
                      : ` · ${(selected.plateScore * 100).toFixed(0)}% on its weakest character`}
                  </dd>
                </>
              )}
              <dt>Event id</dt>
              <dd style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{selected.id}</dd>
            </dl>

            {error ? <div className="error">{error}</div> : null}

            {/* For the entries that should not be there: a test run, a camera
                pointed at a television. Your NVR's own recording is
                untouched — only this event and its still go. */}
            <div className="filters" style={{ justifyContent: 'flex-end' }}>
              <button
                className="btn"
                disabled={deleting === selected.id}
                onClick={() => void remove(selected.id)}
              >
                {deleting === selected.id ? 'Deleting…' : 'Delete this event'}
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
