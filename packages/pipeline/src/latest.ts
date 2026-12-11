/**
 * Keeping up with a live source by throwing work away.
 *
 * A camera produces frames whether or not anything is ready for them. When
 * processing is slower than production — and on a Raspberry Pi running
 * inference for two cameras it sometimes is — the difference has to go
 * somewhere. Queueing is the default and the wrong answer: the backlog is
 * unbounded, every frame in it is staler than the last, and the detections
 * that come out of it describe where somebody was rather than where they
 * are.
 *
 * Measured on this installation before the fix, against the clock burnt into
 * the picture by the camera: the detect stream ran 4s behind, then 12s, then
 * 18s, then 68s, climbing until ffmpeg gave up with "Connection timed out"
 * and respawned, which reset it to zero and started the climb again.
 *
 * So only the newest value survives. The important part is not the dropping
 * but the *draining*: whatever is read is read promptly, which is what keeps
 * ffmpeg writing, which is what keeps it reading RTSP, which is what keeps
 * the frames current.
 */
export class LatestOnly<T> {
  private pending?: T;
  private scheduled = false;
  private dropped = 0;

  constructor(
    private readonly handle: (value: T) => void,
    /**
     * When to run the handler. Defaults to the next turn of the event loop,
     * so that everything already readable is offered first and only the last
     * of it survives — running inline would walk the whole backlog one item
     * at a time, which is the behaviour this exists to remove.
     *
     * Injectable so the dropping can be tested without waiting on a real
     * event loop, which is the only way to assert on timing that is
     * otherwise invisible.
     */
    private readonly schedule: (run: () => void) => void = (run) => {
      setImmediate(run);
    },
  ) {}

  /** How many values have been thrown away. For the log, not for logic. */
  get droppedCount(): number {
    return this.dropped;
  }

  /** True while a value is waiting to be handled. */
  get waiting(): boolean {
    return this.pending !== undefined;
  }

  offer(value: T): void {
    if (this.pending !== undefined) this.dropped += 1;
    this.pending = value;
    if (this.scheduled) return;
    this.scheduled = true;
    this.schedule(() => {
      this.scheduled = false;
      const next = this.pending;
      this.pending = undefined;
      if (next !== undefined) this.handle(next);
    });
  }

  /**
   * Throw away whatever is waiting.
   *
   * For a stream that has dropped: the held value is from before the
   * disconnection, and on a camera it also points into a buffer that is about
   * to be reused.
   */
  clear(): void {
    this.pending = undefined;
  }
}
