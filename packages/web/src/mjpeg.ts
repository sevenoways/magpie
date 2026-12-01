/**
 * Splitting a multipart MJPEG stream into frames.
 *
 * Normally the browser does this and an <img> shows the result. That stops
 * working the moment a proxy rewrites the content-type: Home Assistant's
 * ingress turns `multipart/x-mixed-replace; boundary=magpieframe` into bare
 * `multipart/x-mixed-replace`, and without the boundary the browser cannot
 * parse a body that is otherwise perfectly intact.
 *
 * So this parses it. It is the one piece of the live view that can be wrong in
 * ways that are invisible — a frame cut a byte short still decodes, just with
 * a grey band — so it lives here on its own and is tested.
 */

/** Must match the server's MJPEG_BOUNDARY, used only when the response does
 *  not carry the boundary through. */
export const DEFAULT_BOUNDARY = 'magpieframe';

/** Stop buffering rather than grow without limit when a part never completes. */
export const MAX_BUFFER = 8 * 1024 * 1024;

export interface MjpegParser {
  /** Feed bytes; returns the frames that completed with this chunk. */
  push(chunk: Uint8Array): Uint8Array[];
  /** Bytes currently held, waiting for the rest of a part. */
  readonly pending: number;
}

/** Read the boundary from a response, falling back to the one we send. */
export function boundaryFrom(headers: {
  get(name: string): string | null;
}): string {
  const own = headers.get('x-magpie-boundary');
  if (own) return own.trim();
  const fromType = /boundary=([^;]+)/i.exec(headers.get('content-type') ?? '')?.[1];
  return fromType ? fromType.trim() : DEFAULT_BOUNDARY;
}

export function createMjpegParser(boundary: string): MjpegParser {
  const marker = new TextEncoder().encode(`--${boundary}`);
  const decoder = new TextDecoder();
  let buffer = new Uint8Array(0);

  return {
    get pending(): number {
      return buffer.length;
    },
    push(chunk: Uint8Array): Uint8Array[] {
      const merged = new Uint8Array(buffer.length + chunk.length);
      merged.set(buffer);
      merged.set(chunk, buffer.length);
      buffer = merged;

      const frames: Uint8Array[] = [];
      for (;;) {
        const start = indexOf(buffer, marker, 0);
        if (start === -1) break;

        const headerEnd = indexOfCrLfCrLf(buffer, start);
        if (headerEnd === -1) break;

        const headerText = decoder.decode(buffer.subarray(start, headerEnd));
        const length = Number(/content-length:\s*(\d+)/i.exec(headerText)?.[1] ?? NaN);
        if (!Number.isFinite(length)) {
          // Nothing safe to cut on. Drop this part's headers and look for the
          // next boundary rather than guessing where the image ends.
          buffer = buffer.slice(headerEnd + 4);
          continue;
        }

        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + length) break;

        frames.push(buffer.slice(bodyStart, bodyStart + length));
        buffer = buffer.slice(bodyStart + length);
      }

      if (buffer.length > MAX_BUFFER) {
        // Resynchronise rather than hold megabytes of something unparseable.
        buffer = new Uint8Array(0);
      }
      return frames;
    },
  };
}

/** Index of `needle` in `haystack` at or after `from`, or -1. */
export function indexOf(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  outer: for (let i = from; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/** Index of the CRLFCRLF closing a part's headers, or -1. */
export function indexOfCrLfCrLf(buffer: Uint8Array, from: number): number {
  for (let i = from; i <= buffer.length - 4; i += 1) {
    if (buffer[i] === 13 && buffer[i + 1] === 10 && buffer[i + 2] === 13 && buffer[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}
