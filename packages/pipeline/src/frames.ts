/** Reassembles a byte stream into fixed-size video frames.
 *
 *  ffmpeg's rawvideo output on a pipe arrives in whatever chunk sizes the OS
 *  feels like, which never line up with frame boundaries. Everything
 *  downstream wants whole frames, so this is where that mismatch is absorbed. */
export class FrameAssembler {
  private readonly frameBytes: number;
  private buffered: Buffer[] = [];
  private bufferedLength = 0;

  constructor(
    readonly width: number,
    readonly height: number,
    readonly channels: number,
  ) {
    this.frameBytes = width * height * channels;
  }

  get bytesPerFrame(): number {
    return this.frameBytes;
  }

  /** Feed a chunk; returns every complete frame it completed.
   *
   *  Returns an array because a single large chunk can contain several frames,
   *  and dropping the extras would silently halve the frame rate. */
  push(chunk: Buffer): Buffer[] {
    this.buffered.push(chunk);
    this.bufferedLength += chunk.length;
    if (this.bufferedLength < this.frameBytes) return [];

    const joined =
      this.buffered.length === 1 ? this.buffered[0]! : Buffer.concat(this.buffered, this.bufferedLength);

    const frames: Buffer[] = [];
    let offset = 0;
    while (joined.length - offset >= this.frameBytes) {
      // subarray shares memory with `joined`; consumers must not retain it
      // past the current tick without copying. The camera worker copies when
      // it stores a frame for snapshots.
      frames.push(joined.subarray(offset, offset + this.frameBytes));
      offset += this.frameBytes;
    }

    const remainder = joined.subarray(offset);
    this.buffered = remainder.length ? [Buffer.from(remainder)] : [];
    this.bufferedLength = remainder.length;
    return frames;
  }

  reset(): void {
    this.buffered = [];
    this.bufferedLength = 0;
  }
}
