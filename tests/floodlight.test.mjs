/**
 * Lighting the drive so a night face is a face.
 *
 * The infrared illuminator burns a close face to flat white and no amount of
 * work on the picture afterwards brings it back, so the only fix is white
 * light at the moment somebody is in shot. That makes Magpie something that
 * switches a light in somebody's garden at night, which is a different kind
 * of responsibility from reading a picture — so the rules about when it must
 * NOT fire are tested harder here than the happy path.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  Floodlights,
  parseFloodlights,
} from '../plugins/detect-reolink/dist/floodlight.js';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** A stand-in for Home Assistant that records what it was asked to do. */
function fakeCore(states = {}) {
  const calls = [];
  return {
    calls,
    states: { ...states },
    async stateOf(entityId) {
      return this.states[entityId];
    },
    async callService(domain, service, entityId) {
      calls.push(`${domain}.${service} ${entityId}`);
      this.states[entityId] = service === 'turn_on' ? 'on' : 'off';
      return true;
    },
  };
}

function lights(core, overrides = {}) {
  let clock = 1_000_000;
  const it = new Floodlights({
    lights: [{ cameraId: 'ch1', entityId: 'light.drive' }],
    core,
    log: quiet,
    holdMs: 40,
    cooldownMs: 1000,
    darkEntity: 'sun.sun',
    darkState: 'below_horizon',
    now: () => clock,
    ...overrides,
  });
  return { it, tick: (ms) => (clock += ms), at: () => clock };
}

const dark = () => fakeCore({ 'sun.sun': 'below_horizon', 'light.drive': 'off' });
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

// --- the mapping --------------------------------------------------------

test('a camera is paired with its light', () => {
  const { lights: parsed, problems } = parseFloodlights('ch1=light.drive');
  assert.deepEqual(parsed, [{ cameraId: 'ch1', entityId: 'light.drive' }]);
  assert.deepEqual(problems, []);
});

test('a switch is allowed as well as a light', () => {
  const { lights: parsed } = parseFloodlights('ch1=switch.relay');
  assert.equal(parsed.length, 1);
});

test('something that is not a light is refused, and says so', () => {
  const { lights: parsed, problems } = parseFloodlights('ch1=binary_sensor.person');
  assert.deepEqual(parsed, []);
  assert.match(problems[0], /not a light or a switch/);
});

test('a pair without an equals sign is a problem, not a silent drop', () => {
  const { problems } = parseFloodlights('ch1 light.drive');
  assert.match(problems[0], /cameraId=entity_id/);
});

test('one camera drives one light, not two fighting over it', () => {
  const { lights: parsed } = parseFloodlights('ch1=light.a, ch1=light.b');
  assert.deepEqual(parsed, [{ cameraId: 'ch1', entityId: 'light.b' }]);
});

test('newlines separate as well as commas, and blanks are ignored', () => {
  const { lights: parsed, problems } = parseFloodlights('\n ch1=light.a \n\n ch2=light.b \n');
  assert.equal(parsed.length, 2);
  assert.deepEqual(problems, []);
});

// --- when it must not fire ---------------------------------------------

test('nothing happens in daylight', async () => {
  const core = fakeCore({ 'sun.sun': 'above_horizon', 'light.drive': 'off' });
  const { it } = lights(core);
  await it.personSeen('ch1');
  assert.deepEqual(core.calls, []);
});

test('nothing happens for a camera with no light named', async () => {
  const core = dark();
  const { it } = lights(core);
  await it.personSeen('ch2');
  assert.deepEqual(core.calls, []);
});

test('a light that is already on is left alone', async () => {
  // Somebody standing in their own drive with the floodlight on deliberately
  // should not have Magpie take it off them twenty seconds later.
  const core = fakeCore({ 'sun.sun': 'below_horizon', 'light.drive': 'on' });
  const { it } = lights(core);
  await it.personSeen('ch1');
  assert.deepEqual(core.calls, [], 'not switched, so never switched off either');
});

test('when Home Assistant cannot say whether it is dark, nothing is switched', async () => {
  // Unknown is not dark. The opposite default turns the light on at noon
  // whenever Home Assistant is briefly unreachable.
  const core = fakeCore({ 'light.drive': 'off' });
  const { it } = lights(core);
  await it.personSeen('ch1');
  assert.deepEqual(core.calls, []);
});

// --- the hold -----------------------------------------------------------

test('a person after dark lights the drive, then it goes back off', async () => {
  const core = dark();
  const { it, tick } = lights(core);
  await it.personSeen('ch1');
  assert.deepEqual(core.calls, ['light.turn_on light.drive']);

  // The hold is measured against the injected clock, so the clock has to
  // reach the end of it as well as the timer.
  tick(50);
  await settle(80);
  assert.deepEqual(core.calls, ['light.turn_on light.drive', 'light.turn_off light.drive']);
});

test('a switch is turned on in its own domain, not as a light', async () => {
  const core = fakeCore({ 'sun.sun': 'below_horizon', 'switch.relay': 'off' });
  const { it } = lights(core, { lights: [{ cameraId: 'ch1', entityId: 'switch.relay' }] });
  await it.personSeen('ch1');
  assert.deepEqual(core.calls, ['switch.turn_on switch.relay']);
});

test('somebody still there extends the hold instead of re-switching', async () => {
  const core = dark();
  const { it, tick } = lights(core);
  await it.personSeen('ch1');
  tick(30);
  await it.personSeen('ch1');
  assert.deepEqual(
    core.calls,
    ['light.turn_on light.drive'],
    'the second detection costs no service call',
  );

  // The first hold would have ended by now; the extension has to outlive it.
  await settle(50);
  assert.deepEqual(core.calls, ['light.turn_on light.drive'], 'still lit');

  tick(50);
  await settle(60);
  assert.ok(core.calls.includes('light.turn_off light.drive'), 'and off once they have gone');
});

// --- the cooldown -------------------------------------------------------

test('a second trigger during the cooldown is refused', async () => {
  // A cat, a hedge in wind, or the camera re-triggering on a parked car as
  // the light changes. Without this they strobe the drive all night.
  const core = dark();
  const { it, tick } = lights(core);
  await it.personSeen('ch1');
  tick(50);
  await settle(60);
  assert.deepEqual(core.calls, ['light.turn_on light.drive', 'light.turn_off light.drive']);

  tick(100);
  await it.personSeen('ch1');
  assert.equal(core.calls.length, 2, 'nothing more, the cooldown has not passed');
});

test('once the cooldown has passed it lights again', async () => {
  const core = dark();
  const { it, tick } = lights(core);
  await it.personSeen('ch1');
  tick(50);
  await settle(60);

  tick(2000);
  await it.personSeen('ch1');
  assert.equal(core.calls.length, 3);
  assert.equal(core.calls[2], 'light.turn_on light.drive');
});

// --- shutdown -----------------------------------------------------------

test('stopping puts a held light back', async () => {
  const core = dark();
  const { it } = lights(core);
  await it.personSeen('ch1');
  it.stop();
  await settle(10);
  assert.deepEqual(core.calls, ['light.turn_on light.drive', 'light.turn_off light.drive']);
});

test('stopping does not touch a light that was never held', async () => {
  const core = dark();
  const { it } = lights(core);
  it.stop();
  assert.deepEqual(core.calls, []);
});
