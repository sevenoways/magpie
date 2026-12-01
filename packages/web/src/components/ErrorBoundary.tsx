import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * Keep one broken component from blanking the whole dashboard.
 *
 * React unmounts the entire tree when a render throws, so a single undefined
 * field in one card takes down the NVR's interface and leaves a white page
 * with nothing to go on — which is exactly what happened: an unguarded
 * `camera.zones.length` blanked everything, and the only way to find out why
 * was the browser console.
 *
 * This cannot prevent that class of bug, but it can make it legible: show what
 * failed, keep the page, and offer a reload. Recording is unaffected either
 * way — the server knows nothing about this.
 */
interface State {
  error?: Error;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = {};

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // Into the console, where the stack is readable, rather than swallowed.
    console.error('dashboard crashed:', error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="panel" style={{ margin: 16 }}>
        <div className="panel-head">
          <h2>The dashboard hit an error</h2>
        </div>
        <div className="empty">
          <strong>{error.message}</strong>
          Recording and detection are unaffected — this is the interface only. The browser
          console has the stack.
          <button
            className="btn"
            style={{ marginTop: 12 }}
            onClick={() => this.setState({ error: undefined })}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }
}
