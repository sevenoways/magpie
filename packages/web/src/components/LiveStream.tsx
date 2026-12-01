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

/** How long to wait for the first frame before falling back to stills. */
const FIRST_FRAME_TIMEOUT_MS = 8_000;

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
      // A frame arrived, so the stream works; the watchdog has done its job.
      clearTimeout(watchdog);
      setFrameUrl(next);
      if (previous) URL.revokeObjectURL(previous);
    };

    // Give up if no frame arrives, rather than waiting forever.
    //
    // A failure that throws is easy. The one that does not is a client which
    // buffers the whole response instead of streaming it — some webviews do,
    // and an MJPEG stream never ends, so the read simply never resolves. No
    // error is raised and no frame is shown: the card sits empty while the
    // camera reports itself online, which is exactly how this looked in the
    // Home Assistant app on a phone.
    const watchdog = setTimeout(() => {
      if (!cancelled && !urlRef.current) {
        controller.abort();
        onFallback();
      }
    }, FIRST_FRAME_TIMEOUT_MS);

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
      clearTimeout(watchdog);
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
