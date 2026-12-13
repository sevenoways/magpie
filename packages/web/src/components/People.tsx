import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, apiUrl, relativeTime, type KnownPerson, type PeopleState } from '../api';

/**
 * Naming the faces the cameras have seen.
 *
 * The screen is deliberately plain about what it is doing. Every unnamed face
 * shown here is a photograph of someone — often a stranger — that this machine
 * is holding, and the two things worth making easy are giving one a name and
 * deleting one unseen. Both are one click.
 */
export function People(): JSX.Element {
  const [state, setState] = useState<PeopleState>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [names, setNames] = useState<Record<string, string>>({});
  /**
   * Which face is open at full size.
   *
   * Naming somebody is a decision about a person, and it was being asked from
   * a sixty-four-pixel square — at which size a neighbour, a delivery driver
   * and a stranger all look alike. The pictures to answer it properly were
   * always there; the screen just never showed them.
   */
  const [open, setOpen] = useState<string>();
  /**
   * Which named person has their pictures open.
   *
   * Showing every picture on every row turned a list of two people into a
   * scroll, and the pictures are only wanted when a name is being checked.
   */
  const [openPerson, setOpenPerson] = useState<string>();

  const reload = useCallback(async () => {
    try {
      setState(await api.people());
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void reload();
    // Faces arrive as events do, so this list is worth refreshing while open.
    const timer = setInterval(() => void reload(), 15_000);
    return () => clearInterval(timer);
  }, [reload]);

  if (error) {
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>People</h2>
        </div>
        <div className="empty">{error}</div>
      </section>
    );
  }

  if (!state) {
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>People</h2>
        </div>
        <div className="empty">Loading…</div>
      </section>
    );
  }

  if (!state.enabled) {
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>People</h2>
          <span className="count">off</span>
        </div>
        <div className="empty">
          <strong>Face recognition is switched off</strong>
          Detecting that <em>someone</em> is in the driveway is one thing. Recording{' '}
          <em>who</em> builds a list that includes visitors and passers-by who never agreed to be
          in it, so it is off until you ask for it. Everything stays on this machine.
          <pre
            style={{
              marginTop: 12,
              textAlign: 'left',
              fontSize: 12.5,
              background: 'var(--bg-sunken)',
              padding: '10px 12px',
              borderRadius: 6,
            }}
          >
{`plugins:
  recognise-faces:
    enabled: true`}
          </pre>
          Add that to <code>config.yaml</code> and restart.
        </div>
      </section>
    );
  }

  if (!state.ready) {
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>People</h2>
        </div>
        <div className="empty">
          <strong>The face models are not loaded</strong>
          The log says why. Usually they are simply missing — the add-on image ships with them,
          but a checkout needs <code>npm run model:fetch -- --yunet</code> and{' '}
          <code>--sface</code>.
        </div>
      </section>
    );
  }

  const name = async (faceId: string, personId?: string): Promise<void> => {
    const typed = (names[faceId] ?? '').trim();
    if (!personId && !typed) return;
    setBusy(faceId);
    try {
      await api.nameFace({ faceId, ...(personId ? { personId } : { name: typed }) });
      setNames((prev) => ({ ...prev, [faceId]: '' }));
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const forget = async (what: { faceId?: string; personId?: string }): Promise<void> => {
    setBusy(what.faceId ?? what.personId);
    try {
      await api.forgetFace(what);
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  /**
   * Remove one example of a person.
   *
   * The confirmation is not ceremony. Until this existed the only repair for
   * a gallery with a wrong face in it was Forget, which throws away the good
   * examples with the bad; this button is the precise version of that, and a
   * mis-click here deletes a face the person was correctly named from.
   */
  const forgetExample = async (person: KnownPerson, n: number): Promise<void> => {
    const last = person.examples === 1;
    const asked = last
      ? `That is the only example of ${person.name} left, so removing it forgets them. Carry on?`
      : `Remove this face from ${person.name}? Magpie will stop matching on it.`;
    if (!window.confirm(asked)) return;

    setBusy(`${person.id}:${n}`);
    try {
      const { forgotten } = await api.forgetExample({ personId: person.id, n });
      if (forgotten) setOpenPerson(undefined);
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <div className="stack">
      <section className="panel">
        <div className="panel-head">
          <h2>Faces to name</h2>
          <span className="count">{state.unknown.length}</span>
        </div>

        {state.unknown.length === 0 ? (
          <div className="empty">
            Nothing waiting. Faces appear here when a person is detected and Magpie does not
            recognise them.
          </div>
        ) : (
          <div className="events">
            {state.unknown.map((face) => (
              <div key={face.id} className="event" style={{ alignItems: 'flex-start', gap: 12 }}>
                <button
                  type="button"
                  onClick={() => setOpen(open === face.id ? undefined : face.id)}
                  title={open === face.id ? 'Show less' : 'See this person properly'}
                  aria-expanded={open === face.id}
                  style={{
                    padding: 0,
                    border: 0,
                    background: 'none',
                    cursor: 'pointer',
                    lineHeight: 0,
                  }}
                >
                  <img
                    src={apiUrl(`/api/plugins/recognise-faces/face?id=${face.id}`)}
                    alt="Unrecognised face"
                    width={112}
                    height={112}
                    style={{
                      borderRadius: 6,
                      // contain, not cover: a crop that is not quite square
                      // gets letterboxed rather than having someone's chin
                      // sliced off to fill a box.
                      objectFit: 'contain',
                      background: 'var(--bg-sunken)',
                    }}
                  />
                </button>
                <div style={{ flex: 1 }}>
                  <div className="event-sub">
                    {face.cameraId} · {relativeTime(face.at)}
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
                    <input
                      type="text"
                      placeholder="Name"
                      value={names[face.id] ?? ''}
                      onChange={(e) => setNames((prev) => ({ ...prev, [face.id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void name(face.id);
                      }}
                      style={{ width: 140 }}
                      aria-label="Name for this face"
                    />
                    <button
                      className="btn"
                      data-variant="primary"
                      onClick={() => void name(face.id)}
                      disabled={busy !== undefined || !(names[face.id] ?? '').trim()}
                    >
                      {busy === face.id ? 'Saving…' : 'Name'}
                    </button>

                    {/* Attaching to someone already known is the common case
                        after the first few: the same person, another angle. */}
                    {state.people.length > 0 && (
                      <select
                        value=""
                        onChange={(e) => e.target.value && void name(face.id, e.target.value)}
                        disabled={busy !== undefined}
                        aria-label="Add to an existing person"
                      >
                        <option value="">or someone known…</option>
                        {state.people.map((person) => (
                          <option key={person.id} value={person.id}>
                            {person.name}
                          </option>
                        ))}
                      </select>
                    )}

                    <button
                      className="btn"
                      onClick={() => void forget({ faceId: face.id })}
                      disabled={busy !== undefined}
                    >
                      Delete
                    </button>
                  </div>

                  {open === face.id && (
                    <div
                      style={{
                        marginTop: 12,
                        display: 'flex',
                        gap: 12,
                        alignItems: 'flex-start',
                        flexWrap: 'wrap',
                      }}
                    >
                      {/* The whole person, which is what actually answers
                          "who is this": build, clothes, where they are
                          standing. Shown first and largest for that reason. */}
                      {face.hasScene !== false && (
                        <img
                          src={apiUrl(
                            `/api/plugins/recognise-faces/face?id=${face.id}&view=scene`,
                          )}
                          alt="The person this face was found in"
                          // Faces queued before the wider picture was kept
                          // have none. Rather than show a broken image, the
                          // row quietly falls back to the face alone.
                          onError={(e) => {
                            e.currentTarget.style.display = 'none';
                          }}
                          style={{
                            maxWidth: 'min(100%, 420px)',
                            borderRadius: 6,
                            background: 'var(--bg-sunken)',
                          }}
                        />
                      )}
                      <img
                        src={apiUrl(`/api/plugins/recognise-faces/face?id=${face.id}`)}
                        alt="Unrecognised face, full size"
                        style={{
                          maxWidth: 'min(100%, 240px)',
                          borderRadius: 6,
                          background: 'var(--bg-sunken)',
                        }}
                      />
                      <div className="hint" style={{ flexBasis: '100%' }}>
                        Cut from the recording at its own resolution, so this is as much of
                        this person as the camera saw. If it is still not enough to say who
                        they are, it is not a face worth naming — delete it.
                      </div>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="toolbar">
          <span className="hint">
            These are photographs of people, kept on this machine until you name or delete them.
            The most recent {state.unknown.length > 0 ? '' : 'forty '}are kept; older ones fall off
            on their own.
          </span>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>Known people</h2>
          <span className="count">{state.people.length}</span>
        </div>

        {state.people.length === 0 ? (
          <div className="empty">Nobody yet. Name a face above and they appear here.</div>
        ) : (
          <div className="events">
            {state.people.map((person) => {
              const open = openPerson === person.id;
              return (
                <Fragment key={person.id}>
                  <div className="person">
                    <button
                      type="button"
                      className="person-open"
                      aria-expanded={open}
                      onClick={() => setOpenPerson(open ? undefined : person.id)}
                    >
                      {person.photos > 0 ? (
                        <img
                          className="person-avatar"
                          src={apiUrl(
                            `/api/plugins/recognise-faces/face?personId=${person.id}&n=0`,
                          )}
                          alt=""
                          width={32}
                          height={32}
                        />
                      ) : (
                        <span className="person-avatar" aria-hidden="true">
                          {person.name.trim().slice(0, 1).toUpperCase()}
                        </span>
                      )}
                      <span className="person-line">
                        <span className="person-name">{person.name}</span>
                        <span className="person-meta">
                          {person.examples} example{person.examples === 1 ? '' : 's'} · known
                          since {relativeTime(person.createdAt)}
                        </span>
                        <span className="person-caret">{open ? '\u25be' : '\u25b8'}</span>
                      </span>
                    </button>
                    <button
                      className="btn"
                      onClick={() => void forget({ personId: person.id })}
                      disabled={busy !== undefined}
                    >
                      {busy === person.id ? 'Forgetting\u2026' : 'Forget'}
                    </button>
                  </div>
                  {/*
                    The pictures, on request. A list of names alone cannot be
                    checked: two pictures of a neighbour filed under your own
                    name look exactly like a working setup until somebody is
                    greeted by the wrong one.
                  */}
                  {open && (
                    <div className="person-examples">
                      {/*
                        One tile per example, pictured or not, each with the
                        means to remove it. Every one of these is a face
                        Magpie will answer to this name for, so this is the
                        list to check when somebody is being recognised in
                        the wrong people — and the place to fix it without
                        forgetting the person wholesale.
                      */}
                      {Array.from({ length: person.examples }, (_, n) => {
                        const pictured = person.pictures?.[n] ?? n < person.photos;
                        const working = busy === `${person.id}:${n}`;
                        return (
                          <figure className="person-example" key={n}>
                            {pictured ? (
                              <img
                                src={apiUrl(
                                  `/api/plugins/recognise-faces/face?personId=${person.id}&n=${n}`,
                                )}
                                alt={`${person.name}, example ${n + 1}`}
                                width={96}
                                height={96}
                              />
                            ) : (
                              <span className="person-example-blank" aria-hidden="true">
                                ?
                              </span>
                            )}
                            <figcaption>
                              <button
                                type="button"
                                className="btn btn-small"
                                onClick={() => void forgetExample(person, n)}
                                disabled={busy !== undefined}
                                title={
                                  pictured
                                    ? 'Remove this face from this person'
                                    : 'No picture was kept of this example. Remove it anyway.'
                                }
                              >
                                {working ? 'Removing\u2026' : 'Not them'}
                              </button>
                            </figcaption>
                          </figure>
                        );
                      })}
                      {person.photos < person.examples && (
                        <span className="hint">
                          {person.examples - person.photos} of these{' '}
                          {person.examples - person.photos === 1 ? 'has' : 'have'} no picture:
                          they were learned before Magpie kept one for every example. They
                          still count towards who gets recognised, and can be removed from
                          here like any other.
                        </span>
                      )}
                    </div>
                  )}
                </Fragment>
              );
            })}
          </div>
        )}

        <div className="toolbar">
          <span className="hint">
            These are the faces Magpie answers to each name for, kept so you can check the
            name is on the right person. <strong>Not them</strong> removes one face and the
            numbers behind it; Forget removes the person entirely. Either way, a name that is
            no longer known is also taken off the events it was shown on — the sightings stay,
            but nothing goes on claiming who they were.
          </span>
        </div>
      </section>
    </div>
  );
}
