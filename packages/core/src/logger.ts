import type { Logger } from '@magpie/sdk';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

export interface LogSink {
  (entry: { level: LogLevel; scope: string; message: string; at: number }): void;
}

/**
 * Console logger with a level threshold and optional fan-out.
 *
 * The sink exists so the web UI can show a live log without the core needing
 * to know the UI is there: the server registers a sink that pushes onto the
 * WebSocket bus.
 */
export class ConsoleLogger implements Logger {
  private sinks: LogSink[] = [];

  constructor(
    private level: LogLevel = 'info',
    private readonly scope = 'magpie',
  ) {}

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  addSink(sink: LogSink): () => void {
    this.sinks.push(sink);
    return () => {
      this.sinks = this.sinks.filter((s) => s !== sink);
    };
  }

  /** A logger that shares this one's level and sinks but tags a new scope.
   *  Each plugin gets one, so log lines say where they came from. */
  child(scope: string): Logger {
    const parent = this;
    return {
      debug: (m, ...r) => parent.write('debug', scope, m, r),
      info: (m, ...r) => parent.write('info', scope, m, r),
      warn: (m, ...r) => parent.write('warn', scope, m, r),
      error: (m, ...r) => parent.write('error', scope, m, r),
    };
  }

  debug(message: string, ...rest: unknown[]): void {
    this.write('debug', this.scope, message, rest);
  }
  info(message: string, ...rest: unknown[]): void {
    this.write('info', this.scope, message, rest);
  }
  warn(message: string, ...rest: unknown[]): void {
    this.write('warn', this.scope, message, rest);
  }
  error(message: string, ...rest: unknown[]): void {
    this.write('error', this.scope, message, rest);
  }

  private write(level: LogLevel, scope: string, message: string, rest: unknown[]): void {
    if (LEVELS[level] < LEVELS[this.level]) return;
    const at = Date.now();
    const stamp = new Date(at).toISOString().slice(11, 23);
    const line = `${stamp} ${level.toUpperCase().padEnd(5)} ${scope}: ${message}`;
    const stream = level === 'error' || level === 'warn' ? console.error : console.log;
    if (rest.length) stream(line, ...rest);
    else stream(line);

    for (const sink of this.sinks) {
      // A broken sink must never take the process down or swallow the log.
      try {
        sink({ level, scope, message, at });
      } catch {
        // Ignored deliberately.
      }
    }
  }
}
