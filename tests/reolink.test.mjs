/**
 * Taking detections from the camera instead of from the sub stream.
 *
 * The parts worth pinning down are the ones that fail silently: a sensor
 * mapping with a typo in it, a handshake that never completes, and a box
 * that comes back from a letterboxed square in the wrong place. Each of
 * those looks exactly like "the feature does not work" from outside.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSensorLinks, entityIds, labelFor } from '../plugins/detect-reolink/dist/sensors.js';
import { step } from '../plugins/detect-reolink/dist/protocol.js';
import {
  authFromOptions,
  channelFromPath,
  labelForKind,
  parseAiState,
  parseLogin,
  urlsFromOptions,
} from '../plugins/detect-reolink/dist/nvr.js';
import {
  bestFor,
  jpegSize,
  letterbox,
  unletterbox,
  tilesFor,
  unTile,
} from '../plugins/recognise-faces/dist/locate.js';

test('a mapping becomes links, with the label read off the entity', () => {
  const { links, problems } = parseSensorLinks(
    'rln8-410-ch1=binary_sensor.front_door_person, rln8-410-ch2=binary_sensor.backyard_vehicle',
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(links, [
    { cameraId: 'rln8-410-ch1', entityId: 'binary_sensor.front_door_person', label: 'person' },
    { cameraId: 'rln8-410-ch2', entityId: 'binary_sensor.backyard_vehicle', label: 'car' },
  ]);
});

test('newlines separate as well as commas, and spacing is forgiven', () => {
  const { links } = parseSensorLinks('\n  a=binary_sensor.x_person \n\n b=binary_sensor.y_animal\n');
  assert.deepEqual(links.map((l) => l.cameraId), ['a', 'b']);
});

test('a typo is reported rather than silently dropped', () => {
  // The failure this guards against: a mapping that looks fine, a plugin
  // that starts cleanly, and a camera that simply never fires.
  const { links, problems } = parseSensorLinks(
    'rln8-410-ch1=sensor.front_door_person,oops,c=binary_sensor.x_banana',
  );
  assert.deepEqual(links, []);
  assert.equal(problems.length, 3);
  assert.match(problems[0], /not a binary_sensor/);
  assert.match(problems[1], /cameraId=entity_id/);
  assert.match(problems[2], /person, vehicle, animal/);
});

test('the same sensor twice fires once', () => {
  const { links } = parseSensorLinks('a=binary_sensor.x_person,b=binary_sensor.x_person');
  assert.equal(links.length, 1);
  assert.equal(links[0].cameraId, 'b');
});

test('entityIds lists each entity once', () => {
  const { links } = parseSensorLinks('a=binary_sensor.x_person,a=binary_sensor.y_person');
  assert.deepEqual(entityIds(links), ['binary_sensor.x_person', 'binary_sensor.y_person']);
});

test('pet counts as an animal, and vehicle as a car', () => {
  assert.equal(labelFor('binary_sensor.x_pet'), 'animal');
  assert.equal(labelFor('binary_sensor.x_vehicle'), 'car');
  assert.equal(labelFor('binary_sensor.x_doorbell'), undefined);
});

const opts = { token: 'tok', entityIds: ['binary_sensor.x_person'] };

test('the handshake answers the token challenge and then subscribes', () => {
  const auth = step({ type: 'auth_required' }, opts);
  assert.deepEqual(auth.send, { type: 'auth', access_token: 'tok' });

  const subscribe = step({ type: 'auth_ok' }, opts);
  assert.equal(subscribe.send.type, 'subscribe_trigger');
  assert.deepEqual(subscribe.send.trigger.entity_id, ['binary_sensor.x_person']);
  // No `to` filter: the clearing edge closes the event.
  assert.equal(subscribe.send.trigger.to, undefined);
});

test('a refused token is reported, not retried for ever in silence', () => {
  const outcome = step({ type: 'auth_invalid', message: 'nope' }, opts);
  assert.equal(outcome.failed, 'nope');
});

test('a refused subscription is reported', () => {
  const outcome = step({ id: 1, type: 'result', success: false, error: { message: 'bad' } }, opts);
  assert.equal(outcome.failed, 'bad');
});

test('a confirmed subscription is ready', () => {
  assert.deepEqual(step({ id: 1, type: 'result', success: true }, opts), { ready: true });
});

test('a firing sensor is read, with Home Assistant\'s own timestamp', () => {
  const outcome = step(
    {
      type: 'event',
      event: {
        variables: {
          trigger: {
            entity_id: 'binary_sensor.x_person',
            to_state: { state: 'on', last_changed: '2026-12-11T19:40:00.000Z' },
          },
        },
      },
    },
    opts,
  );
  assert.deepEqual(outcome.fired, {
    entityId: 'binary_sensor.x_person',
    on: true,
    at: Date.parse('2026-12-11T19:40:00.000Z'),
  });
});

test('a clearing sensor is read as the end, not as another sighting', () => {
  const outcome = step(
    {
      type: 'event',
      event: {
        variables: {
          trigger: { entity_id: 'binary_sensor.x_person', to_state: { state: 'off' } },
        },
      },
    },
    opts,
  );
  assert.equal(outcome.fired.on, false);
});

test('an unavailable sensor is not read as the person leaving', () => {
  // A camera dropping off the network must not look like a cleared event,
  // or it would close an event that is still happening.
  const outcome = step(
    {
      type: 'event',
      event: {
        variables: {
          trigger: { entity_id: 'binary_sensor.x_person', to_state: { state: 'unavailable' } },
        },
      },
    },
    opts,
  );
  assert.deepEqual(outcome, { ignore: true });
});

test('rubbish on the socket is ignored rather than thrown', () => {
  assert.deepEqual(step(null, opts), { ignore: true });
  assert.deepEqual(step({ type: 'pong' }, opts), { ignore: true });
  assert.deepEqual(step({ type: 'event', event: {} }, opts), { ignore: true });
});

test('a wide frame letterboxed into a square keeps its proportions', () => {
  // 5120x1920 is what these cameras actually produce.
  const { scale, padX, padY } = letterbox(5120, 1920, 640, 640);
  assert.equal(scale, 640 / 5120);
  assert.equal(padX, 0);
  assert.equal(padY, (640 - 1920 * (640 / 5120)) / 2);
});

test('a box found in the square comes back where it belongs', () => {
  const source = { width: 5120, height: 1920 };
  const { scale, padX, padY } = letterbox(source.width, source.height);

  // A person a quarter of the way across and halfway down the real frame.
  const real = { x: 0.25, y: 0.5, width: 0.1, height: 0.3 };
  // Where the detector would see them in the padded square.
  const inSquare = {
    x: (real.x * source.width * scale + padX) / 640,
    y: (real.y * source.height * scale + padY) / 640,
    width: (real.width * source.width * scale) / 640,
    height: (real.height * source.height * scale) / 640,
  };

  const back = unletterbox(inSquare, source.width, source.height);
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(Math.abs(back[key] - real[key]) < 1e-9, `${key}: ${back[key]} vs ${real[key]}`);
  }
});

test('a box running off the edge is clamped into the frame', () => {
  // ffmpeg will not crop a negative rectangle, so this is the difference
  // between a face and an error.
  const back = unletterbox({ x: -0.5, y: -0.5, width: 2, height: 2 }, 5120, 1920);
  assert.ok(back.x >= 0 && back.y >= 0);
  assert.ok(back.x + back.width <= 1 + 1e-9);
  assert.ok(back.y + back.height <= 1 + 1e-9);
});

test('the best detection for a label wins, and weak ones are refused', () => {
  const results = [
    { label: 'person', score: 0.5, box: { x: 0, y: 0, width: 1, height: 1 } },
    { label: 'person', score: 0.9, box: { x: 0.1, y: 0, width: 1, height: 1 } },
    { label: 'car', score: 0.99, box: { x: 0.2, y: 0, width: 1, height: 1 } },
  ];
  assert.equal(bestFor(results, 'person', 0.4).score, 0.9);
  assert.equal(bestFor(results, 'person', 0.95), undefined);
  assert.equal(bestFor(results, 'dog', 0.1), undefined);
});

test('a JPEG reports its own size', () => {
  // Minimal JPEG: SOI, an APP0 to be skipped, then a SOF0 saying 1920x5120.
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08]),
    Buffer.from([0x07, 0x80]), // height 1920
    Buffer.from([0x14, 0x00]), // width 5120
    Buffer.alloc(8),
  ]);
  assert.deepEqual(jpegSize(jpeg), { width: 5120, height: 1920 });
});

test('something that is not a JPEG reports nothing', () => {
  assert.equal(jpegSize(Buffer.from('not a jpeg')), undefined);
  assert.equal(jpegSize(Buffer.alloc(0)), undefined);
});

test('a pong is traffic, not something to act on', () => {
  // The silence watchdog only means anything if something answers. A pong
  // must be ignored by the state machine but still count as a message.
  assert.deepEqual(step({ id: 7, type: 'pong' }, opts), { ignore: true });
});

test('a result for a ping id is not mistaken for the subscription', () => {
  // Ping ids start at 2 for exactly this reason: a failed result carrying
  // id 1 means the subscription was refused, and nothing else should be
  // able to report that.
  assert.deepEqual(
    step({ id: 9, type: 'result', success: false, error: { message: 'no' } }, opts),
    { ignore: true },
  );
});

// Tiling: the geometry that decides whether a crop lands on a person or on
// empty tarmac. Every one of these is a way it can be silently wrong.

test('a near-square frame is not sliced at all', () => {
  // Below the aspect threshold the letterbox wastes little, so slicing
  // would buy a second detector run and almost no resolution.
  const tiles = tilesFor(1280, 1024);
  assert.equal(tiles.length, 1);
  assert.deepEqual(tiles[0], { x: 0, y: 0, width: 1280, height: 1024 });
});

test('an ordinary widescreen frame is sliced too', () => {
  // 16:9 is past the threshold on purpose. Whole, a 1920x1080 frame scales
  // by a third; in two square slices it scales by nearly two thirds, and
  // missing somebody is a worse outcome than one more detector run.
  const tiles = tilesFor(1920, 1080);
  assert.equal(tiles.length, 2);
  assert.equal(tiles[0].x, 0);
  assert.equal(tiles[1].x + tiles[1].width, 1920);
});

test('a panoramic frame is sliced into overlapping squares', () => {
  const tiles = tilesFor(5120, 1920);
  assert.ok(tiles.length >= 3, `sliced into ${tiles.length}`);
  for (const tile of tiles) {
    assert.equal(tile.height, 1920, 'slices are full height');
    assert.equal(tile.width, 1920, 'slices are square');
    assert.ok(tile.x >= 0, `slice starts at ${tile.x}`);
    assert.ok(tile.x + tile.width <= 5120, `slice ends at ${tile.x + tile.width}`);
  }
  // The whole width is covered, with no gap between neighbours.
  assert.equal(tiles[0].x, 0);
  assert.equal(tiles.at(-1).x + tiles.at(-1).width, 5120);
  for (let i = 1; i < tiles.length; i += 1) {
    const overlap = tiles[i - 1].x + tiles[i - 1].width - tiles[i].x;
    assert.ok(overlap > 0, `slices ${i - 1} and ${i} leave a gap of ${-overlap}px`);
  }
});

test('slicing wins back the resolution the letterbox was throwing away', () => {
  // The point of the whole exercise, as a number. A person 300px tall in a
  // 5120x1920 frame is 37px to the detector whole, and 100px sliced.
  const whole = 640 / 5120;
  const sliced = 640 / tilesFor(5120, 1920)[0].width;
  assert.ok(sliced > whole * 2, `sliced scale ${sliced} vs whole ${whole}`);
});

test('a box found in the last slice maps to the right of the frame', () => {
  // The classic way this goes wrong: the slice offset is dropped and every
  // person found on the right of a panorama is cropped from the left.
  const tiles = tilesFor(5120, 1920);
  const last = tiles.at(-1);
  const middle = { x: 0.5, y: 0.25, width: 0.1, height: 0.5 };
  const back = unTile(middle, last, 5120, 1920);
  const expected = (last.x + 0.5 * last.width) / 5120;
  assert.ok(Math.abs(back.x - expected) < 1e-9, `${back.x} should be ${expected}`);
  assert.ok(back.x > 0.5, 'a box in the last slice belongs in the right half');
});

test('a box in the first slice is where it always was', () => {
  const first = tilesFor(5120, 1920)[0];
  const back = unTile({ x: 0.25, y: 0, width: 0.1, height: 0.5 }, first, 5120, 1920);
  assert.ok(Math.abs(back.x - (0.25 * 1920) / 5120) < 1e-9);
});

test('a box running off a slice is clamped to the frame', () => {
  const last = tilesFor(5120, 1920).at(-1);
  const back = unTile({ x: 0.9, y: 0.9, width: 0.5, height: 0.5 }, last, 5120, 1920);
  assert.ok(back.x + back.width <= 1 + 1e-9, 'box stays inside the frame');
  assert.ok(back.y + back.height <= 1 + 1e-9);
});

test('a frame too wide to cover is still sliced rather than given up on', () => {
  const tiles = tilesFor(8000, 1000);
  assert.ok(tiles.length > 1, 'an extreme panorama is still sliced');
  assert.equal(tiles[0].x, 0);
  assert.equal(tiles.at(-1).x + tiles.at(-1).width, 8000);
});

test('a frame with no size is handled rather than divided by zero', () => {
  assert.deepEqual(tilesFor(0, 0), [{ x: 0, y: 0, width: 0, height: 0 }]);
});

// Asking the NVR directly. The replies are undocumented enough that the
// shapes below are the specification, and every one of them is a way a
// silent dead poller could look exactly like a quiet driveway.

test('the channel comes out of the stream path', () => {
  assert.equal(channelFromPath('rtsp://u:p@10.0.0.2:554/Preview_01_main'), 1);
  assert.equal(channelFromPath('rtsp://u:p@10.0.0.2:554/Preview_02_sub'), 2);
  assert.equal(channelFromPath('rtsp://u:p@10.0.0.2:554/h264Preview_11_main'), 11);
  assert.equal(channelFromPath('rtsp://u:p@10.0.0.2:554/live/ch00_0'), undefined);
});

test('credentials come from the camera rather than being asked for twice', () => {
  const fromFields = authFromOptions({ host: '10.0.0.2', username: 'admin', password: 'hunter2' });
  assert.deepEqual(fromFields, { host: '10.0.0.2', username: 'admin', password: 'hunter2' });

  const fromUrl = authFromOptions({ main: 'rtsp://admin:hunter2@10.0.0.2:554/Preview_01_main' });
  assert.equal(fromUrl.host, '10.0.0.2');
  assert.equal(fromUrl.username, 'admin');
  assert.equal(fromUrl.password, 'hunter2');
});

test('the RTSP port is not borrowed for the HTTP API', () => {
  // 554 is RTSP. The API speaks HTTP on 80, and pointing at 554 would fail
  // every request in a way that looks like the camera being down.
  const auth = authFromOptions({ host: '10.0.0.2', port: 554, username: 'a', password: 'b' });
  assert.equal(auth.port, undefined);
});

test('a camera that gives no credentials yields none rather than a half one', () => {
  assert.equal(authFromOptions({ host: '10.0.0.2' }), undefined);
  assert.equal(authFromOptions({ main: 'rtsp://10.0.0.2:554/Preview_01_main' }), undefined);
  assert.equal(authFromOptions({}), undefined);
});

test('every stream a camera declares is offered for reading a channel from', () => {
  const urls = urlsFromOptions({
    main: 'rtsp://h/Preview_01_main',
    streams: [{ url: 'rtsp://h/Preview_03_sub' }, { notAUrl: 1 }],
  });
  assert.ok(urls.includes('rtsp://h/Preview_01_main'));
  assert.ok(urls.includes('rtsp://h/Preview_03_sub'));
});

test('an alarming person is read out of a GetAiState reply', () => {
  const state = parseAiState([
    {
      cmd: 'GetAiState',
      code: 0,
      value: {
        channel: 0,
        people: { alarm_state: 1, support: 1 },
        vehicle: { alarm_state: 0, support: 1 },
        dog_cat: { alarm_state: 0, support: 1 },
      },
    },
  ]);
  assert.equal(state.alarms.get('people'), true);
  assert.equal(state.alarms.get('vehicle'), false);
  // The channel number is in there and is not a kind of thing.
  assert.equal(state.alarms.has('channel'), false);
});

test('a kind the camera does not support is not reported as quiet', () => {
  // Reporting it as false would be a claim the camera never made, and would
  // make "no animal seen" indistinguishable from "cannot see animals".
  const state = parseAiState([
    { code: 0, value: { people: { alarm_state: 0, support: 1 }, dog_cat: { alarm_state: 0, support: 0 } } },
  ]);
  assert.equal(state.alarms.has('dog_cat'), false);
  assert.equal(state.alarms.get('people'), false);
});

test('an error reply is nothing, not a quiet camera', () => {
  assert.equal(parseAiState([{ cmd: 'GetAiState', code: 1, error: { detail: 'login required' } }]), undefined);
  assert.equal(parseAiState([]), undefined);
  assert.equal(parseAiState(undefined), undefined);
  assert.equal(parseAiState({ value: {} }), undefined);
});

test("Reolink's names become Magpie's", () => {
  assert.equal(labelForKind('people'), 'person');
  assert.equal(labelForKind('vehicle'), 'car');
  // One flag covers both animals, so it cannot honestly be called either.
  assert.equal(labelForKind('dog_cat'), 'animal');
  assert.equal(labelForKind('face'), undefined);
});

test('a login is read with its lease, and renewed before it expires', () => {
  const before = Date.now();
  const got = parseLogin([{ cmd: 'Login', code: 0, value: { Token: { name: 'abc123', leaseTime: 3600 } } }]);
  assert.equal(got.token, 'abc123');
  // Early, so a token never expires mid-sweep.
  assert.ok(got.expiresAt < before + 3600 * 1000, 'renews before the lease runs out');
  assert.ok(got.expiresAt > before + 3000 * 1000, 'but not absurdly early');
});

test('a refused login is nothing rather than an empty token', () => {
  assert.equal(parseLogin([{ code: 1, error: { detail: 'login failed' } }]), undefined);
  assert.equal(parseLogin([{ value: { Token: { name: '' } } }]), undefined);
  assert.equal(parseLogin([]), undefined);
});
