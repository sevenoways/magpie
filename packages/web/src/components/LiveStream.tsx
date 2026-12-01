import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { boundaryFrom, createMjpegParser } from '../mjpeg';

/**
 * Live view, parsed here rather than by the browser.
 *
 * An <img> pointed at an MJPEG endpoint is the obvious way to do this, and it
 * works — until the stream goes through Home Assistant's ingress, which
 * rewrites `multipart/x-mixed-replace; boundary=magpieframe` to
 * `multipart/x-mixed-replace`. The body arrives untouched, but without the
 * boundary parameter the browser cannot parse the parts, so the image fails
 * and the card shows "no picture available" over a perfectly good stream.
 *
 * So the parts are split here. We know our own boundary, the server also sends
 * it in a header of its own that survives proxying, and frames become blob
 * URLs. Same single connection, same bandwidth, and it no longer depends on a
 * proxy preserving a header parameter.
 */

export function LiveStream({
  cameraId,
  fps = 4,
  alt,
  onFallback,
}: {
  cameraId: string;
  fps?: number;
  alt: string;
  /** Called when the stream cannot be used, so the caller can show stills. */
  onFallback: () => void;
}): JSX.Element {
  const [frameUrl, setFrameUrl] = useState<string>();
  const urlRef = useRef<string>();

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    const show = (blob: Blob): void => {
      const next = URL.createObjectURL(blob);
      // Revoke the previous frame only once the next one exists, or the img
      // flickers through an empty src between frames.
      const previous = urlRef.current;
      urlRef.current = next;
      setFrameUrl(next);
      if (previous) URL.revokeObjectURL(previous);
    };

    const run = async (): Promise<void> => {
      try {
        const response = await fetch(api.streamUrl(cameraId, fps), { signal: controller.signal });
        if (!response.ok || !response.body) throw new Error(`stream failed: ${response.status}`);

        const parser = createMjpegParser(boundaryFrom(response.headers));
        const reader = response.body.getReader();

        for (;;) {
          const { done, value } = await reader.read();
          if (done || cancelled) break;
          const frames = parser.push(value);
          // Only the newest matters: if several arrived while we were busy,
          // showing the older ones would be playing catch-up on a live view.
          const latest = frames[frames.length - 1];
          if (latest) show(new Blob([latest], { type: 'image/jpeg' }));
        }

        if (!cancelled) onFallback();
      } catch (err) {
        if (cancelled || (err as Error).name === 'AbortError') return;
        onFallback();
      }
    };

    void run();

    return () => {
      cancelled = true;
      controller.abort();
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = undefined;
      }
    };
  }, [cameraId, fps, onFallback]);

  // Until the first frame lands there is nothing to show, and an <img> with no
  // src would render as a broken image.
  return frameUrl ? <img src={frameUrl} alt={alt} /> : <div className="camera-video" />;
}
