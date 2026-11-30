import { spawn, type ChildProcess } from 'node:child_process';
import type { Logger } from '@magpie/sdk';

/**
 * ffmpeg-to-SRTP streaming for HomeKit.
 *
 * HomeKit will not accept a plain RTSP stream: it negotiates an SRTP session
 * with its own keys, payload type and MTU, and expects h264 inside those
 * parameters. This builds the matching ffmpeg command.
 *
 * Worth being clear about what is and is not verified: the SRTP parameter
 * handling here follows the HAP specification and the shape of the ffmpeg
 * invocation is standard, but it has not been exercised against a real Home
 * app on this machine. Treat live streaming as needing a first-run check;
 * motion sensors and snapshots do not depend on any of this.
 */

export interface SessionInfo {
  address: string;
  ipv6: boolean;
  videoPort: number;
  videoReturnPort: number;
  videoCryptoSuite: number;
  videoSRTP: Buffer;
  videoSSRC: number;
  audioPort?: number;
  audioReturnPort?: number;
  audioSRTP?: Buffer;
  audioSSRC?: number;
}

export interface StreamRequest {
  width: number;
  height: number;
  fps: number;
  /** Kilobits per second HomeKit has asked for. */
  bitrate: number;
}

export interface StreamOptions {
  ffmpegPath: string;
  /** Source the camera's main stream, so HomeKit gets full resolution. */
  sourceUrl: string;
  transport: 'tcp' | 'udp';
  log: Logger;
  /** True when the source is already h264 and can be copied rather than
   *  re-encoded. Copying is dramatically cheaper but only works if the
   *  camera's resolution and bitrate are already within what HomeKit asked
   *  for. */
  allowCopy?: boolean;
  /** Use NVIDIA NVENC when a re-encode is unavoidable. */
  hardwareEncoder?: 'nvenc' | 'qsv' | 'none';
}

/** One live HomeKit stream. */
export class HomeKitStream {
  private child?: ChildProcess;

  constructor(
    private readonly session: SessionInfo,
    private readonly request: StreamRequest,
    private readonly opts: StreamOptions,
  ) {}

  start(): void {
    const args = this.buildArgs();
    this.opts.log.debug(`homekit stream: ffmpeg ${args.join(' ')}`);
    const child = spawn(this.opts.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const errors: string[] = [];
    child.stderr?.on('data', (chunk: Buffer) => {
      errors.push(chunk.toString('utf8'));
      if (errors.length > 10) errors.shift();
    });
    child.on('exit', (code) => {
      if (code !== 0 && code !== 255) {
        // 255 is ffmpeg's code when terminated, which is the normal path when
        // HomeKit closes a stream.
        this.opts.log.warn(`homekit stream ended (${code}): ${errors.join('').trim().slice(-400)}`);
      }
      this.child = undefined;
    });
    this.child = child;
  }

  private buildArgs(): string[] {
    const { session, request, opts } = this;
    const args: string[] = ['-hide_banner', '-loglevel', 'warning', '-nostdin'];

    if (opts.sourceUrl.startsWith('rtsp')) {
      args.push('-rtsp_transport', opts.transport);
    }
    args.push('-i', opts.sourceUrl);
    args.push('-an', '-sn', '-dn');

    if (opts.allowCopy) {
      args.push('-c:v', 'copy');
    } else {
      const encoder =
        opts.hardwareEncoder === 'nvenc'
          ? 'h264_nvenc'
          : opts.hardwareEncoder === 'qsv'
            ? 'h264_qsv'
            : 'libx264';
      args.push('-c:v', encoder);
      // HomeKit requires baseline-compatible h264 with no B-frames.
      args.push('-pix_fmt', 'yuv420p');
      args.push('-profile:v', 'high', '-level:v', '4.0');
      args.push('-bf', '0');
      if (encoder === 'libx264') {
        args.push('-preset', 'veryfast', '-tune', 'zerolatency');
      }
      args.push('-r', String(request.fps));
      args.push('-vf', `scale=${request.width}:${request.height}`);
      args.push('-b:v', `${request.bitrate}k`);
      args.push('-maxrate', `${request.bitrate}k`, '-bufsize', `${request.bitrate * 2}k`);
      // A keyframe every second keeps HomeKit's time-to-first-picture short.
      args.push('-g', String(request.fps));
    }

    args.push('-payload_type', '99');
    args.push('-ssrc', String(session.videoSSRC));
    args.push('-f', 'rtp');
    args.push('-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80');
    args.push('-srtp_out_params', session.videoSRTP.toString('base64'));
    // srtp_mki is not set: HomeKit does not use a master key identifier.
    const host = session.ipv6 ? `[${session.address}]` : session.address;
    args.push(
      `srtp://${host}:${session.videoPort}?rtcpport=${session.videoPort}&pkt_size=1316`,
    );

    return args;
  }

  stop(): void {
    if (!this.child) return;
    const child = this.child;
    this.child = undefined;
    try {
      child.kill('SIGTERM');
    } catch {
      // Already gone.
    }
    setTimeout(() => {
      try {
        if (!child.killed) child.kill('SIGKILL');
      } catch {
        // Already reaped.
      }
    }, 2_000).unref();
  }

  get running(): boolean {
    return !!this.child;
  }
}
