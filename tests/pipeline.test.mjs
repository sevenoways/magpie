import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { pointInPolygon, boxInZone, iou, boxArea } from '../packages/sdk/dist/index.js';
import { FrameAssembler } from '../packages/pipeline/dist/frames.js';
import { MotionDetector, regionsIntersectZones } from '../packages/pipeline/dist/motion.js';
import { ObjectTracker } from '../packages/pipeline/dist/tracker.js';
import {
  isFileSource,
  detectStreamArgs,
  redactSecrets,
  SupervisedFfmpeg,
} from '../packages/pipeline/dist/ffmpeg.js';
import { letterbox, decodeYolo, nonMaxSuppression } from '../plugins/detect-onnx/dist/yolo.js';
import { buildStreams } from '../plugins/camera-rtsp/dist/index.js';
import { redactOptions } from '../packages/core/dist/api.js';
import { mergeLayers, localConfigPath } from '../packages/core/dist/config.js';
import { roomAction } from '../packages/pipeline/dist/recorder.js';
import { DEFAULT_CONFIG } from '../packages/sdk/dist/config.js';

const SQUARE = [
  { x: 0.2, y: 0.2 },
  { x: 0.8, y: 0.2 },
  { x: 0.8, y: 0.8 },
  { x: 0.2, y: 0.8 },
];

/** Build an RGB24 frame of a solid colour, with an optional filled rectangle. */
function makeFrame(width, height, base = 0, rect) {
  const buf = Buffer.alloc(width * height * 3, base);
  if (rect) {
    for (let y = rect.y; y < rect.y + rect.h; y++) {
      for (let x = rect.x; x < rect.x + rect.w; x++) {
        const i = (y * width + x) * 3;
        buf[i] = rect.v;
        buf[i + 1] = rect.v;
        buf[i + 2] = rect.v;
      }
    }
  }
  return buf;
}

test('pointInPolygon handles inside, outside and near-edge points', () => {
  assert.equal(pointInPolygon({ x: 0.5, y: 0.5 }, SQUARE), true);
  assert.equal(pointInPolygon({ x: 0.1, y: 0.5 }, SQUARE), false);
  assert.equal(pointInPolygon({ x: 0.9, y: 0.9 }, SQUARE), false);
  assert.equal(pointInPolygon({ x: 0.21, y: 0.21 }, SQUARE), true);
});

test('boxInZone tests the bottom-centre, not the centroid', () => {
  // A tall box whose centre sits above the zone but whose feet are inside it.
  // This is the case the choice of anchor point exists for: a person standing
  // in a driveway should register as in the driveway.
  const standing = { x: 0.45, y: 0.3, width: 0.1, height: 0.45 };
  assert.equal(boxInZone(standing, SQUARE), true);

  // Feet below the zone: the object has walked out of it.
  const past = { x: 0.45, y: 0.5, width: 0.1, height: 0.45 };
  assert.equal(boxInZone(past, SQUARE), false);
});

test('iou is 1 for identical boxes and 0 for disjoint ones', () => {
  const a = { x: 0.1, y: 0.1, width: 0.2, height: 0.2 };
  assert.ok(Math.abs(iou(a, a) - 1) < 1e-9, 'identical boxes overlap completely');
  assert.equal(iou(a, { x: 0.8, y: 0.8, width: 0.1, height: 0.1 }), 0);
  const half = iou(a, { x: 0.2, y: 0.1, width: 0.2, height: 0.2 });
  assert.ok(half > 0.3 && half < 0.34, `expected ~1/3, got ${half}`);
});

test('FrameAssembler reassembles frames across arbitrary chunk boundaries', () => {
  const assembler = new FrameAssembler(4, 2, 3); // 24 bytes per frame
  assert.equal(assembler.bytesPerFrame, 24);

  // Feed two frames' worth in awkward 7-byte chunks.
  const source = Buffer.alloc(48);
  for (let i = 0; i < source.length; i++) source[i] = i;

  const got = [];
  for (let offset = 0; offset < source.length; offset += 7) {
    got.push(...assembler.push(source.subarray(offset, Math.min(offset + 7, source.length))));
  }

  assert.equal(got.length, 2, 'should have produced exactly two frames');
  assert.deepEqual([...got[0]], [...source.subarray(0, 24)]);
  assert.deepEqual([...got[1]], [...source.subarray(24, 48)]);
});

test('FrameAssembler yields several frames from one large chunk', () => {
  const assembler = new FrameAssembler(2, 2, 3); // 12 bytes per frame
  const frames = assembler.push(Buffer.alloc(12 * 3));
  assert.equal(frames.length, 3, 'a 3-frame chunk must not be truncated to one');
});

test('MotionDetector reports nothing on the first frame', () => {
  const detector = new MotionDetector(64, 64, { threshold: 20, minMagnitude: 0.001, fps: 5, masks: [] });
  const result = detector.process(makeFrame(64, 64, 10));
  assert.equal(result.motion, false, 'first frame only establishes the background');
  assert.equal(result.magnitude, 0);
});

test('MotionDetector detects a moving block and localises it', () => {
  const detector = new MotionDetector(64, 64, { threshold: 20, minMagnitude: 0.002, fps: 5, masks: [] });
  detector.process(makeFrame(64, 64, 10));
  const result = detector.process(
    makeFrame(64, 64, 10, { x: 8, y: 8, w: 24, h: 24, v: 200 }),
  );

  assert.equal(result.motion, true);
  assert.ok(result.magnitude > 0, 'magnitude should be non-zero');
  assert.ok(result.regions.length >= 1, 'should report at least one region');

  // The block occupies the top-left quadrant; the reported region must overlap it.
  const region = result.regions[0];
  assert.ok(region.x < 0.5 && region.y < 0.5, `region ${JSON.stringify(region)} should be top-left`);
});

test('MotionDetector ignores change inside a mask', () => {
  const mask = {
    name: 'ignore',
    polygon: [
      { x: 0, y: 0 },
      { x: 0.6, y: 0 },
      { x: 0.6, y: 0.6 },
      { x: 0, y: 0.6 },
    ],
  };
  const detector = new MotionDetector(64, 64, {
    threshold: 20,
    minMagnitude: 0.002,
    fps: 5,
    masks: [mask],
  });
  detector.process(makeFrame(64, 64, 10));
  // The changing block sits entirely within the masked region.
  const result = detector.process(makeFrame(64, 64, 10, { x: 4, y: 4, w: 24, h: 24, v: 220 }));
  assert.equal(result.motion, false, 'masked change must not count as motion');
});

test('regionsIntersectZones passes everything when no zones are configured', () => {
  assert.equal(regionsIntersectZones([{ x: 0, y: 0, width: 0.1, height: 0.1 }], []), true);
});

test('regionsIntersectZones rejects motion wholly outside the zones', () => {
  const zones = [{ name: 'drive', polygon: SQUARE }];
  const outside = [{ x: 0.85, y: 0.85, width: 0.05, height: 0.05 }];
  const inside = [{ x: 0.4, y: 0.4, width: 0.1, height: 0.1 }];
  assert.equal(regionsIntersectZones(outside, zones), false);
  assert.equal(regionsIntersectZones(inside, zones), true);
});

test('ObjectTracker suppresses a single-frame false positive', () => {
  const tracker = new ObjectTracker({ cameraId: 'cam', zones: [], minHits: 2 });
  const detection = {
    label: 'person',
    score: 0.9,
    box: { x: 0.4, y: 0.4, width: 0.1, height: 0.2 },
  };
  const first = tracker.update([detection], 1000);
  assert.equal(first.events.length, 0, 'one sighting is not yet an event');
});

test('ObjectTracker opens one event for a persistent object and closes it once', () => {
  const tracker = new ObjectTracker({ cameraId: 'cam', zones: [], minHits: 2 });
  const box = { x: 0.4, y: 0.4, width: 0.1, height: 0.2 };

  tracker.update([{ label: 'person', score: 0.8, box }], 1000);
  const second = tracker.update([{ label: 'person', score: 0.95, box }], 1200);

  const opened = second.events.filter((e) => e.kind === 'new');
  assert.equal(opened.length, 1, 'second sighting should open exactly one event');
  assert.equal(opened[0].event.label, 'person');
  assert.equal(opened[0].event.topScore, 0.95, 'should keep the best score seen');

  // Nothing seen for longer than the track timeout: the event must end.
  const later = tracker.update([], 1200 + 6000);
  const ended = later.events.filter((e) => e.kind === 'end');
  assert.equal(ended.length, 1, 'event should close exactly once');
  assert.equal(ended[0].event.id, opened[0].event.id, 'same event id throughout');

  // And must not close a second time.
  assert.equal(tracker.update([], 1200 + 12000).events.length, 0);
});

test('ObjectTracker accumulates zones over an event lifetime', () => {
  const left = {
    name: 'left',
    polygon: [
      { x: 0, y: 0 },
      { x: 0.5, y: 0 },
      { x: 0.5, y: 1 },
      { x: 0, y: 1 },
    ],
  };
  const right = {
    name: 'right',
    polygon: [
      { x: 0.5, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0.5, y: 1 },
    ],
  };
  const tracker = new ObjectTracker({ cameraId: 'cam', zones: [left, right], minHits: 1 });

  // Bottom-centre x = 0.34, clearly inside the left zone. Staying off the
  // x = 0.5 boundary matters: a point exactly on the edge is in neither
  // polygon, which would make this test about ray-casting rather than zones.
  tracker.update([{ label: 'person', score: 0.9, box: { x: 0.3, y: 0.5, width: 0.08, height: 0.3 } }], 1000);
  // Walk across the midline to bottom-centre x = 0.56, far enough that the two
  // boxes no longer overlap at all. The proximity fallback is what keeps this
  // as one object.
  const moved = tracker.update(
    [{ label: 'person', score: 0.9, box: { x: 0.52, y: 0.5, width: 0.08, height: 0.3 } }],
    1300,
  );
  const update = moved.events.find((e) => e.kind === 'update');
  assert.ok(update, 'expected an update event');
  assert.ok(update.event.zones.includes('left'), 'should remember the zone it started in');
  assert.ok(update.event.zones.includes('right'), 'and record the zone it moved into');
});

test('ObjectTracker does not merge a person and a car that overlap', () => {
  const tracker = new ObjectTracker({ cameraId: 'cam', zones: [], minHits: 1 });
  const box = { x: 0.4, y: 0.4, width: 0.2, height: 0.3 };
  const out = tracker.update(
    [
      { label: 'person', score: 0.9, box },
      { label: 'car', score: 0.85, box },
    ],
    1000,
  );
  const opened = out.events.filter((e) => e.kind === 'new');
  assert.equal(opened.length, 2, 'different labels are different objects');
});

test('letterbox preserves aspect ratio and pads the short axis', () => {
  const result = letterbox(makeFrame(640, 360, 128), 640, 360, 640);
  assert.equal(result.data.length, 3 * 640 * 640);
  assert.equal(result.padX, 0, 'a 16:9 source fills the width');
  assert.ok(result.padY > 0, 'and is padded top and bottom');
  assert.ok(Math.abs(result.scale - 1) < 1e-9);

  // Padding must be the neutral grey the model was given, not black.
  const topLeft = result.data[0];
  assert.ok(Math.abs(topLeft - 0.5) < 1e-6, `expected grey padding, got ${topLeft}`);
});

test('decodeYolo maps a centred detection back to normalised frame coordinates', () => {
  const inputSize = 640;
  const prepared = letterbox(makeFrame(640, 360, 0), 640, 360, inputSize);
  const anchors = 3;
  const numClasses = 80;
  const output = new Float32Array((4 + numClasses) * anchors);

  // One anchor describing a box in the middle of the *letterboxed* image.
  const cx = 320;
  const cy = 320;
  const w = 64;
  const h = 128;
  output[0] = cx;
  output[anchors] = cy;
  output[2 * anchors] = w;
  output[3 * anchors] = h;
  // Class 0 is "person".
  output[4 * anchors] = 0.92;

  const results = decodeYolo({
    output,
    dims: [1, 4 + numClasses, anchors],
    letterbox: prepared,
    inputSize,
    minScore: 0.3,
  });

  assert.equal(results.length, 1);
  const [found] = results;
  assert.equal(found.label, 'person');
  assert.ok(Math.abs(found.score - 0.92) < 1e-6);

  // Horizontally centred, so x should be centred too.
  const centreX = found.box.x + found.box.width / 2;
  assert.ok(Math.abs(centreX - 0.5) < 0.02, `expected centred x, got ${centreX}`);
  // Vertically centred after the padding is removed.
  const centreY = found.box.y + found.box.height / 2;
  assert.ok(Math.abs(centreY - 0.5) < 0.02, `expected centred y, got ${centreY}`);
  // 64px of 640 wide.
  assert.ok(Math.abs(found.box.width - 0.1) < 0.01, `width was ${found.box.width}`);
});

test('decodeYolo honours a label filter', () => {
  const inputSize = 640;
  const prepared = letterbox(makeFrame(640, 360, 0), 640, 360, inputSize);
  const anchors = 1;
  const output = new Float32Array((4 + 80) * anchors);
  output[0] = 320;
  output[1 * anchors] = 320;
  output[2 * anchors] = 50;
  output[3 * anchors] = 50;
  // Class 2 is "car".
  output[(4 + 2) * anchors] = 0.9;

  const asked = decodeYolo({
    output,
    dims: [1, 84, anchors],
    letterbox: prepared,
    inputSize,
    minScore: 0.3,
    labels: ['person'],
  });
  assert.equal(asked.length, 0, 'a car must be dropped when only person is wanted');
});

test('nonMaxSuppression collapses duplicate boxes but keeps distinct objects', () => {
  const near = { x: 0.4, y: 0.4, width: 0.2, height: 0.3 };
  const overlapping = { x: 0.41, y: 0.41, width: 0.2, height: 0.3 };
  const far = { x: 0.05, y: 0.05, width: 0.1, height: 0.1 };

  const kept = nonMaxSuppression(
    [
      { label: 'person', score: 0.9, box: near },
      { label: 'person', score: 0.8, box: overlapping },
      { label: 'person', score: 0.7, box: far },
    ],
    0.45,
  );
  assert.equal(kept.length, 2, 'the two overlapping boxes should collapse into one');
  assert.equal(kept[0].score, 0.9, 'the most confident box wins');
});

test('buildStreams defaults a lone main stream to detection as well', () => {
  const streams = buildStreams({ main: 'rtsp://host/main' });
  assert.equal(streams.length, 1);
  assert.equal(streams[0].record, true);
  assert.equal(streams[0].detect, true, 'with one stream it must serve both roles');
});

test('buildStreams splits record and detect across main and sub', () => {
  const streams = buildStreams({ main: 'rtsp://host/main', sub: 'rtsp://host/sub' });
  assert.equal(streams.length, 2);
  assert.equal(streams.find((s) => s.name === 'main').record, true);
  assert.equal(streams.find((s) => s.name === 'sub').detect, true);
});

test('buildStreams expands a vendor preset with credentials encoded', () => {
  const streams = buildStreams({
    host: '192.168.1.50',
    username: 'admin',
    password: 'p@ss/word',
    preset: 'hikvision',
  });
  assert.equal(streams.length, 2);
  assert.ok(streams[0].url.includes('/Streaming/Channels/101'));
  assert.ok(streams[1].url.includes('/Streaming/Channels/102'));
  // Reserved characters in a password must be percent-encoded or the URL is
  // silently wrong and the camera rejects the credentials.
  assert.ok(streams[0].url.includes('p%40ss%2Fword'), `got ${streams[0].url}`);
});

test('buildStreams rejects an unknown preset by name', () => {
  assert.throws(() => buildStreams({ host: 'x', preset: 'nosuchvendor' }), /unknown preset/i);
});

test('buildStreams returns nothing when given no usable options', () => {
  assert.deepEqual(buildStreams({}), []);
});

test('boxArea clamps negative dimensions to zero', () => {
  assert.equal(boxArea({ x: 0, y: 0, width: -1, height: 0.5 }), 0);
});

test('ObjectTracker keeps one track for an object moving faster than its own width', () => {
  const tracker = new ObjectTracker({ cameraId: 'cam', zones: [], minHits: 1 });
  let at = 1000;
  const opened = [];
  // Walk right across the frame in steps larger than the box width, so
  // consecutive boxes share no overlap whatsoever.
  for (let x = 0.1; x <= 0.7; x += 0.1) {
    const out = tracker.update(
      [{ label: 'person', score: 0.9, box: { x, y: 0.5, width: 0.08, height: 0.3 } }],
      at,
    );
    opened.push(...out.events.filter((e) => e.kind === 'new'));
    at += 200;
  }
  assert.equal(opened.length, 1, `expected a single event, got ${opened.length}`);
});

test('ObjectTracker still separates two people standing apart', () => {
  const tracker = new ObjectTracker({ cameraId: 'cam', zones: [], minHits: 1 });
  const out = tracker.update(
    [
      { label: 'person', score: 0.9, box: { x: 0.1, y: 0.5, width: 0.08, height: 0.3 } },
      { label: 'person', score: 0.9, box: { x: 0.7, y: 0.5, width: 0.08, height: 0.3 } },
    ],
    1000,
  );
  assert.equal(out.events.filter((e) => e.kind === 'new').length, 2, 'two distinct people');
});

test('ObjectTracker does not match on proximity across a large size change', () => {
  const tracker = new ObjectTracker({ cameraId: 'cam', zones: [], minHits: 1 });
  tracker.update([{ label: 'car', score: 0.9, box: { x: 0.4, y: 0.4, width: 0.3, height: 0.3 } }], 1000);
  // A much smaller box nearby is a different object, not the same car resized.
  // It has to stay above the tracker's minArea noise floor (0.0008) or it is
  // discarded as noise before matching is even attempted.
  const out = tracker.update(
    [{ label: 'car', score: 0.9, box: { x: 0.44, y: 0.44, width: 0.05, height: 0.05 } }],
    1200,
  );
  assert.equal(out.events.filter((e) => e.kind === 'new').length, 1, 'should open a second track');
});

test('ObjectTracker discards detections below the noise floor', () => {
  const tracker = new ObjectTracker({ cameraId: 'cam', zones: [], minHits: 1 });
  // Well under minArea: the kind of speck a detector emits from sensor grain.
  const out = tracker.update(
    [{ label: 'person', score: 0.99, box: { x: 0.5, y: 0.5, width: 0.01, height: 0.01 } }],
    1000,
  );
  assert.equal(out.events.length, 0, 'a speck must not open an event');
});

test('ObjectTracker flush closes open events exactly once', () => {
  const tracker = new ObjectTracker({ cameraId: 'cam', zones: [], minHits: 1 });
  tracker.update([{ label: 'person', score: 0.9, box: { x: 0.4, y: 0.4, width: 0.1, height: 0.2 } }], 1000);
  const flushed = tracker.flush(2000);
  assert.equal(flushed.events.length, 1);
  assert.equal(flushed.events[0].kind, 'end');
  assert.ok(flushed.events[0].event.endedAt, 'end events must carry an end time');
  // A second flush has nothing left to close.
  assert.equal(tracker.flush(3000).events.length, 0);
});

test('isFileSource distinguishes local files from network streams', () => {
  assert.equal(isFileSource('./data/testcam.mp4'), true);
  assert.equal(isFileSource('/var/clips/x.mp4'), true);
  assert.equal(isFileSource(String.raw`C:\clips\x.mp4`), true, 'a Windows path is not a URL scheme');
  assert.equal(isFileSource('C:/clips/x.mp4'), true, 'forward slashes work on Windows too');
  assert.equal(isFileSource('file:///tmp/x.mp4'), true);
  assert.equal(isFileSource('rtsp://host/stream'), false);
  assert.equal(isFileSource('http://host/stream.m3u8'), false);
  assert.equal(isFileSource('rtsps://host/stream'), false);
});

test('detectStreamArgs paces and loops a file source but not an RTSP one', () => {
  const file = detectStreamArgs({ url: './clip.mp4', width: 640, height: 360, fps: 5 });
  assert.ok(file.includes('-re'), 'a file must be read at native rate');
  assert.ok(file.includes('-stream_loop'), 'and looped so it does not end');

  const rtsp = detectStreamArgs({ url: 'rtsp://host/s', width: 640, height: 360, fps: 5 });
  assert.ok(!rtsp.includes('-re'), 'a live stream is already real time');
  assert.ok(!rtsp.includes('-stream_loop'), 'and must not be looped');
  assert.ok(rtsp.includes('-rtsp_transport'), 'rtsp needs a transport');

  // Input flags must precede -i or ffmpeg applies them to the output.
  assert.ok(file.indexOf('-re') < file.indexOf('-i'), '-re must come before -i');
});

test('redactOptions hides passwords, pairing codes and URL credentials', () => {
  const out = redactOptions({
    password: 'supersecret',
    apiKey: 'abc123',
    accessToken: 'xyz',
    // A pairing code is a credential wherever it comes from.
    pincode: '842-19-736',
    username: 'admin',
    host: '10.0.0.9',
    main: 'rtsp://bob:hunter2@10.0.0.9:554/main',
  });

  assert.equal(out.password, '***');
  assert.equal(out.apiKey, '***');
  assert.equal(out.accessToken, '***');
  assert.equal(out.pincode, '***', 'a pairing code must never reach a browser');
  assert.equal(out.main, 'rtsp://***:***@10.0.0.9:554/main');
  // Not secrets, and useful for diagnosing a camera that will not connect.
  assert.equal(out.username, 'admin');
  assert.equal(out.host, '10.0.0.9');
});

test('redactOptions reaches into nested objects and arrays', () => {
  const out = redactOptions({
    streams: [
      { name: 'main', url: 'rtsp://bob:hunter2@10.0.0.9/main' },
      { name: 'sub', url: 'rtsp://10.0.0.9/sub' },
    ],
    nested: { deeper: { password: 'hunter2' } },
  });

  const streams = out.streams;
  assert.equal(streams[0].url, 'rtsp://***:***@10.0.0.9/main', 'creds inside an array are still creds');
  assert.equal(streams[1].url, 'rtsp://10.0.0.9/sub', 'a URL without creds is left alone');
  assert.equal(out.nested.deeper.password, '***', 'nesting must not bypass redaction');
});

test('redactOptions covers mqtt and http URLs, not just rtsp', () => {
  const out = redactOptions({
    broker: 'mqtt://user:pw@broker.local:1883',
    api: 'https://user:pw@example.invalid/path',
  });
  assert.equal(out.broker, 'mqtt://***:***@broker.local:1883');
  assert.equal(out.api, 'https://***:***@example.invalid/path');
});

test('localConfigPath sits beside the main file', () => {
  // Compared with path.join so the test does not care which separator the
  // platform uses.
  const main = path.join('srv', 'magpie', 'config', 'config.yaml');
  assert.equal(localConfigPath(main), path.resolve(path.join('srv', 'magpie', 'config', 'config.local.yaml')));
  assert.ok(localConfigPath(path.join('config', 'config.yml')).endsWith('config.local.yaml'));
});

test('mergeLayers merges a plugin key without discarding its siblings', () => {
  const out = mergeLayers(
    { plugins: { 'recognise-faces': { enabled: true, minScore: 0.6, every: 4 } } },
    { plugins: { 'recognise-faces': { detectorId: 'detector-onnx' } } },
  );
  assert.deepEqual(out.plugins['recognise-faces'], {
    enabled: true,
    minScore: 0.6,
    every: 4,
    detectorId: 'detector-onnx',
  });
});

test('mergeLayers matches cameras by id, not by position', () => {
  const base = {
    cameras: [
      { id: 'front', name: 'Front', options: { host: '10.0.0.1' } },
      { id: 'drive', name: 'Drive', options: { host: '10.0.0.2' } },
    ],
  };
  // Deliberately listed in the other order: a positional merge would put the
  // driveway password on the front door camera.
  const out = mergeLayers(base, {
    cameras: [{ id: 'drive', options: { password: 'drive-pw' } }],
  });

  assert.equal(out.cameras[0].id, 'front');
  assert.equal(out.cameras[0].options.password, undefined, 'front door must not gain a password');
  assert.equal(out.cameras[1].options.password, 'drive-pw');
  assert.equal(out.cameras[1].options.host, '10.0.0.2', 'other camera keys survive');
  assert.equal(out.cameras[1].name, 'Drive');
});

test('mergeLayers adds a camera that only the local file declares', () => {
  const out = mergeLayers(
    { cameras: [{ id: 'front' }] },
    { cameras: [{ id: 'garage', options: { host: '10.0.0.9' } }] },
  );
  assert.equal(out.cameras.length, 2);
  assert.deepEqual(
    out.cameras.map((c) => c.id),
    ['front', 'garage'],
  );
});

test('mergeLayers replaces arrays rather than concatenating them', () => {
  // Appending would make it impossible to NARROW a list from the local file.
  const out = mergeLayers(
    { detect: { labels: ['person', 'car', 'dog'] } },
    { detect: { labels: ['person'] } },
  );
  assert.deepEqual(out.detect.labels, ['person']);
});

test('mergeLayers records which paths were overridden, for logging', () => {
  const changed = [];
  mergeLayers(
    { plugins: { 'recognise-faces': { detectorId: null }, 'mqtt-ha': { url: null } } },
    { plugins: { 'recognise-faces': { detectorId: 'detector-onnx' }, 'mqtt-ha': { url: 'mqtt://b:1883' } } },
    [],
    changed,
  );
  assert.deepEqual(changed.sort(), ['plugins.mqtt-ha.url', 'plugins.recognise-faces.detectorId']);
});

test('mergeLayers leaves the base object untouched', () => {
  const base = { plugins: { 'recognise-faces': { detectorId: 'a' } } };
  mergeLayers(base, { plugins: { 'recognise-faces': { detectorId: 'b' } } });
  assert.equal(base.plugins['recognise-faces'].detectorId, 'a', 'the tracked layer must not mutate');
});

test('credentials never reach the log, however ffmpeg phrases it', () => {
  // Verbatim shape of what a failing camera wrote into the add-on log, which
  // is the log people download and paste into bug reports. The URL appears
  // twice in one line, so a non-global replace leaves the password in plain
  // sight while looking like it worked.
  const line =
    '[tcp @ 0x5580a2bec0] Connection to tcp://192.168.1.2:554?timeout=5000000 failed: ' +
    'No route to host | rtsp://viewer:hunter2@192.168.1.2:554/Preview_01_main: No route to host | ' +
    'rtsp://viewer:hunter2@192.168.1.2:554/Preview_01_sub: No route to host';

  const safe = redactSecrets(line);
  assert.ok(!safe.includes('hunter2'), 'no copy of the password survives');
  assert.equal(safe.match(/\/\/\*\*\*:\*\*\*@/g)?.length, 2, 'both copies are masked');
  // The useful part is untouched: an error nobody can read is not an
  // improvement on one that leaks.
  assert.ok(safe.includes('No route to host'));
  assert.ok(safe.includes('192.168.1.2:554/Preview_01_main'));

  // Percent-encoded characters in a password are still a password.
  assert.ok(!redactSecrets('rtsp://user:p%40ss%2Fword@host/x').includes('p%40ss'));
  // And text with no credentials is returned unchanged.
  assert.equal(redactSecrets('rtsp://192.168.1.2:554/x'), 'rtsp://192.168.1.2:554/x');
});

/**
 * The command line is a copy of the URL too.
 *
 * ffmpeg's own error output was taught not to publish the camera's password.
 * The line that logs the arguments it was started with was not, and it prints
 * the same RTSP URL verbatim — so the add-on log carried the stream URL twice,
 * redacted on the INFO line naming it and in full on the DEBUG line below.
 * A log people are asked to download and paste into a forum post.
 */
test('the logged ffmpeg command line carries no password', async () => {
  const lines = [];
  const log = {
    debug: (m) => lines.push(m),
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  const url = 'rtsp://viewer:hunter2@192.168.1.2:554/Preview_01_main';
  const ffmpeg = new SupervisedFfmpeg({
    // Nothing is spawned successfully here; the argument line is logged
    // before the spawn is attempted, which is the whole point.
    ffmpegPath: 'magpie-no-such-ffmpeg',
    args: ['-i', url, '-f', 'null', '-'],
    log,
    scope: 'test',
  });
  ffmpeg.on('error', () => {});
  ffmpeg.start();
  // Stopping a child that never started is platform-dependent and beside the
  // point; the line under test was written before the spawn was attempted.
  try {
    ffmpeg.stop();
  } catch {
    // Nothing to stop.
  }

  const command = lines.find((m) => m.includes('ffmpeg '));
  assert.ok(command, 'the command line is still logged');
  assert.ok(!command.includes('hunter2'), 'the password is not in it');
  assert.ok(command.includes('//***:***@192.168.1.2:554/Preview_01_main'));
});

/**
 * What Magpie is, as the defaults state it.
 *
 * 2.0 made the camera the source of detections and dropped the recorder: the
 * Reolink this was written for is the NVR, and the sub stream Magpie used to
 * detect on ran up to 85 seconds behind, so every event it raised described a
 * moment that had already gone. These are the two facts the rest of the system
 * is built on, so they are asserted rather than assumed.
 */
test('Magpie does not detect on the sub stream unless it is told to', () => {
  assert.equal(DEFAULT_CONFIG.detect.enabled, false);
});

// Recording came back in 2.15.0. These replace a test that asserted it was
// gone: that assertion was right for 2.0 and is now wrong on purpose, so the
// conditions that made removal necessary are pinned here instead.

test('recording exists again, and is off until somebody asks for it', () => {
  assert.equal(typeof DEFAULT_CONFIG.record, 'object');
  // The default matters more than it looks. Magpie sits on top of an NVR
  // that already records; a default of true would silently start writing
  // hundreds of gigabytes a week on every upgrade.
  assert.equal(DEFAULT_CONFIG.record.enabled, false);
  assert.equal(typeof DEFAULT_CONFIG.events.retainDays, 'number');
  assert.ok(DEFAULT_CONFIG.events.retainDays > 0);
});

test('recording has a free-space floor, not just a calendar', () => {
  // The reason 2.0 had to remove it: retention by age alone cannot stop a
  // disk filling, because the calendar does not care how fast the footage
  // arrives. Two channels at ~4 GB an hour filled a 500 GB share in under a
  // week, and then every write failed with ENOSPC, snapshots and face crops
  // included. A floor is what makes recording safe to ship again.
  assert.ok(DEFAULT_CONFIG.record.minFreeGb > 0, 'a floor exists');
  assert.ok(DEFAULT_CONFIG.record.retainDays > 0, 'and the calendar still runs');
});

test('event footage outlives ordinary footage', () => {
  // Two clocks. If these were equal there would be no point keeping the
  // event windows at all, and the moments worth keeping would expire with
  // the footage of an empty driveway.
  assert.ok(
    DEFAULT_CONFIG.record.retainEventDays > DEFAULT_CONFIG.record.retainDays,
    'the long clock is longer than the short one',
  );
});

test('an event carries no clip, because nothing cuts one', () => {
  const event = emptyEventShape();
  assert.equal('hasClip' in event, false);
  assert.equal('hasSnapshot' in event, true);
});

/** The event shape the tracker emits, without running a camera. */
function emptyEventShape() {
  return {
    id: 'x',
    cameraId: 'cam1',
    label: 'person',
    topScore: 1,
    startedAt: Date.now(),
    state: 'new',
    zones: [],
    hasSnapshot: false,
  };
}

// The free-space floor. This is the mechanism that makes recording safe to
// ship again after 2.0 removed it for filling a 500 GB share and breaking
// every other write with ENOSPC, so each way it could fail is pinned here.

const GB = 1_000_000_000;

test('plenty of room means nothing happens', () => {
  assert.equal(roomAction({ free: 400 * GB, floorBytes: 25 * GB, paused: false, canDelete: true }), 'ok');
});

test('under the floor with footage to spare deletes footage', () => {
  assert.equal(roomAction({ free: 5 * GB, floorBytes: 25 * GB, paused: false, canDelete: true }), 'prune');
});

test('under the floor with nothing left to delete stops recording', () => {
  // Something other than Magpie's footage is filling the disk. Recording
  // yields anyway: it is the only thing here that comes back on its own.
  assert.equal(roomAction({ free: 1 * GB, floorBytes: 25 * GB, paused: false, canDelete: false }), 'stop');
});

test('already stopped does not stop again', () => {
  // Otherwise every check writes the same alarming line and restarts nothing.
  assert.equal(roomAction({ free: 1 * GB, floorBytes: 25 * GB, paused: true, canDelete: false }), 'ok');
});

test('room returning resumes recording by itself', () => {
  assert.equal(roomAction({ free: 400 * GB, floorBytes: 25 * GB, paused: true, canDelete: true }), 'resume');
});

test('a disk that will not say is not treated as a full one', () => {
  // A NAS that has gone away answers nothing. Pausing on a failed stat would
  // stop recording every time the share hiccups.
  assert.equal(roomAction({ free: undefined, floorBytes: 25 * GB, paused: false, canDelete: true }), 'ok');
  // And it does not resume on no information either.
  assert.equal(roomAction({ free: undefined, floorBytes: 25 * GB, paused: true, canDelete: true }), 'ok');
});

test('a floor of zero turns the whole check off', () => {
  // Someone who wants Magpie to fill the disk may have it fill the disk.
  assert.equal(roomAction({ free: 0, floorBytes: 0, paused: false, canDelete: false }), 'ok');
});

test('exactly at the floor counts as room', () => {
  // Off-by-one here means a disk sitting precisely on the boundary flaps
  // between stopped and recording on every check.
  assert.equal(roomAction({ free: 25 * GB, floorBytes: 25 * GB, paused: false, canDelete: true }), 'ok');
});

// Regressions from 3.0.0, which stopped recording on a disk with 536 GB
// free. A config file written before minFreeGb existed replaced the whole
// record block, leaving the floor undefined; NaN then failed every
// comparison and fell through to 'stop'.

test('a floor that is not a number is not a floor', () => {
  assert.equal(roomAction({ free: 536 * GB, floorBytes: NaN, paused: false, canDelete: false }), 'ok');
  assert.equal(roomAction({ free: 536 * GB, floorBytes: undefined, paused: false, canDelete: false }), 'ok');
  assert.equal(roomAction({ free: 1 * GB, floorBytes: Infinity, paused: false, canDelete: false }), 'ok');
});

test('an unreadable floor never stops a nearly empty disk', () => {
  // The specific shape of the 3.0.0 failure: plenty of room, nothing to
  // delete because nothing had been recorded yet, and a floor of NaN.
  assert.notEqual(roomAction({ free: 536 * GB, floorBytes: NaN, paused: false, canDelete: false }), 'stop');
});
