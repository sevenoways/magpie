/**
 * ONVIF parsing, camera grouping, and the config writes that follow.
 *
 * All of it offline. The responses below are the shapes real devices send —
 * a two-profile camera, a four-profile recorder, a discovery answer — with
 * the vendor prefixes left on, because being blind to those prefixes is the
 * one property of this parser that matters most.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  parseDeviceTime,
  parseProbeMatch,
  parseProfiles,
  securityHeader,
  tagText,
  withCredentials,
  withoutCredentials,
} from '../plugins/discover-onvif/dist/onvif.js';
import { channelOf, suggestCameras } from '../plugins/discover-onvif/dist/index.js';
import { addCamera, removeCamera } from '../packages/core/dist/config.js';

const CAMERA_PROFILES = `<?xml version="1.0"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope">
 <SOAP-ENV:Body>
  <trt:GetProfilesResponse xmlns:trt="http://www.onvif.org/ver10/media/wsdl">
   <trt:Profiles token="Profile_1" fixed="true">
    <tt:Name xmlns:tt="http://www.onvif.org/ver10/schema">mainStream</tt:Name>
    <tt:VideoEncoderConfiguration xmlns:tt="http://www.onvif.org/ver10/schema">
     <tt:Encoding>H264</tt:Encoding>
     <tt:Resolution><tt:Width>1920</tt:Width><tt:Height>1080</tt:Height></tt:Resolution>
     <tt:RateControl><tt:FrameRateLimit>25</tt:FrameRateLimit></tt:RateControl>
    </tt:VideoEncoderConfiguration>
   </trt:Profiles>
   <trt:Profiles token="Profile_2" fixed="true">
    <tt:Name xmlns:tt="http://www.onvif.org/ver10/schema">subStream</tt:Name>
    <tt:VideoEncoderConfiguration xmlns:tt="http://www.onvif.org/ver10/schema">
     <tt:Encoding>H264</tt:Encoding>
     <tt:Resolution><tt:Width>640</tt:Width><tt:Height>360</tt:Height></tt:Resolution>
     <tt:RateControl><tt:FrameRateLimit>10</tt:FrameRateLimit></tt:RateControl>
    </tt:VideoEncoderConfiguration>
   </trt:Profiles>
  </trt:GetProfilesResponse>
 </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;

const NVR_PROFILES = `<trt:GetProfilesResponse xmlns:trt="http://www.onvif.org/ver10/media/wsdl">
 <trt:Profiles token="ch1_main"><tt:Name>Channel1_MainStream</tt:Name>
  <tt:Resolution><tt:Width>2560</tt:Width><tt:Height>1440</tt:Height></tt:Resolution></trt:Profiles>
 <trt:Profiles token="ch1_sub"><tt:Name>Channel1_SubStream</tt:Name>
  <tt:Resolution><tt:Width>704</tt:Width><tt:Height>576</tt:Height></tt:Resolution></trt:Profiles>
 <trt:Profiles token="ch2_main"><tt:Name>Channel2_MainStream</tt:Name>
  <tt:Resolution><tt:Width>1920</tt:Width><tt:Height>1080</tt:Height></tt:Resolution></trt:Profiles>
 <trt:Profiles token="ch2_sub"><tt:Name>Channel2_SubStream</tt:Name>
  <tt:Resolution><tt:Width>640</tt:Width><tt:Height>480</tt:Height></tt:Resolution></trt:Profiles>
</trt:GetProfilesResponse>`;

test('profiles parse through whatever namespace prefix a vendor chose', () => {
  const profiles = parseProfiles(CAMERA_PROFILES);
  assert.equal(profiles.length, 2);
  assert.deepEqual(
    profiles.map((p) => [p.token, p.name, p.width, p.height, p.encoding, p.fps]),
    [
      ['Profile_1', 'mainStream', 1920, 1080, 'H264', 25],
      ['Profile_2', 'subStream', 640, 360, 'H264', 10],
    ],
  );
});

test('a camera becomes one entry: biggest stream records, smallest detects', () => {
  const profiles = parseProfiles(CAMERA_PROFILES).map((p) => ({
    ...p,
    streamUri: `rtsp://192.168.1.50:554/${p.token}`,
  }));
  const cameras = suggestCameras(
    { host: '192.168.1.50', port: 80, model: 'DS-2CD2042', profiles },
    { username: 'magpie', password: 'hunter2' },
  );

  assert.equal(cameras.length, 1);
  const [camera] = cameras;
  assert.equal(camera.id, 'ds-2cd2042');
  assert.equal(camera.options.main, 'rtsp://192.168.1.50:554/Profile_1');
  assert.equal(camera.options.sub, 'rtsp://192.168.1.50:554/Profile_2');
  // The tracked half carries no password at all.
  assert.ok(!JSON.stringify(camera.options).includes('hunter2'));
  assert.equal(camera.secrets.main, 'rtsp://magpie:hunter2@192.168.1.50:554/Profile_1');
});

test("an NVR's channels come out as separate cameras, not separate streams", () => {
  const profiles = parseProfiles(NVR_PROFILES).map((p) => ({
    ...p,
    streamUri: `rtsp://192.168.1.10:554/${p.token}`,
  }));
  const cameras = suggestCameras(
    { host: '192.168.1.10', port: 80, model: 'NVR-8CH', profiles },
    {},
  );

  assert.equal(cameras.length, 2, 'four profiles, two channels, two cameras');
  // Grouped from the ch1_/ch2_ in the paths, and named for the channel
  // rather than for whatever the profile happened to be called.
  assert.deepEqual(
    cameras.map((c) => c.id),
    ['nvr-8ch-ch1', 'nvr-8ch-ch2'],
  );
  // Each channel keeps its own pair, biggest first.
  assert.equal(cameras[0].options.main, 'rtsp://192.168.1.10:554/ch1_main');
  assert.equal(cameras[0].options.sub, 'rtsp://192.168.1.10:554/ch1_sub');
  assert.equal(cameras[1].options.main, 'rtsp://192.168.1.10:554/ch2_main');
  // No credentials given, so nothing is destined for the override file.
  assert.equal(cameras[0].secrets, undefined);
});

test('a recorder whose profile names hide the channel is grouped by its paths', () => {
  // Verbatim from a Reolink RLN8-410. The names put every profile in its own
  // group — Profile000 and Profile001 share nothing once the stream role is
  // stripped — while the paths say which channel each one is.
  const profiles = [
    { token: '000', name: 'Profile000_MainStream', width: 5120, height: 1920, fps: 20,
      streamUri: 'rtsp://192.168.1.2:554/Preview_01_main' },
    { token: '001', name: 'Profile001_SubStream', width: 1920, height: 720, fps: 20,
      streamUri: 'rtsp://192.168.1.2:554/Preview_01_sub' },
    { token: '010', name: 'Profile010_MainStream', width: 5120, height: 1920, fps: 20,
      streamUri: 'rtsp://192.168.1.2:554/Preview_02_main' },
    { token: '011', name: 'Profile011_SubStream', width: 1920, height: 720, fps: 20,
      streamUri: 'rtsp://192.168.1.2:554/Preview_02_sub' },
  ];

  const cameras = suggestCameras(
    { host: '192.168.1.2', port: 8000, model: 'RLN8-410', manufacturer: 'REOLINK', profiles },
    {},
  );

  assert.equal(cameras.length, 2, 'two channels, not four profiles');
  assert.deepEqual(cameras.map((c) => c.id), ['rln8-410-ch1', 'rln8-410-ch2']);
  assert.deepEqual(cameras.map((c) => c.name), ['RLN8-410 channel 1', 'RLN8-410 channel 2']);
  // And each one detects on its substream, which is the entire point: 1920x720
  // instead of 5120x1920 is roughly seven times less to decode per frame.
  assert.equal(cameras[0].options.main, 'rtsp://192.168.1.2:554/Preview_01_main');
  assert.equal(cameras[0].options.sub, 'rtsp://192.168.1.2:554/Preview_01_sub');
  assert.equal(cameras[1].options.main, 'rtsp://192.168.1.2:554/Preview_02_main');
  assert.equal(cameras[1].options.sub, 'rtsp://192.168.1.2:554/Preview_02_sub');
});

test('channels are read from the paths real vendors use', () => {
  const channel = (streamUri) => channelOf({ token: 't', name: 'n', streamUri });
  assert.equal(channel('rtsp://h/Preview_01_main'), '1');
  assert.equal(channel('rtsp://h/h264Preview_02_sub'), '2');
  assert.equal(channel('rtsp://h/Streaming/Channels/301'), '3');
  assert.equal(channel('rtsp://h/cam/realmonitor?channel=4&subtype=1'), '4');
  assert.equal(channel('rtsp://h/live/stream1'), undefined, 'no guessing when it does not say');
});

test('the security digest is sha1 over nonce, created and password', () => {
  const created = '2026-12-01T00:00:00Z';
  const header = securityHeader('magpie', 'hunter2', created);

  const nonce = tagText(header, 'Nonce');
  const digest = tagText(header, 'Password');
  assert.ok(nonce && digest);

  const expected = createHash('sha1')
    .update(
      Buffer.concat([
        Buffer.from(nonce, 'base64'),
        Buffer.from(created, 'utf8'),
        Buffer.from('hunter2', 'utf8'),
      ]),
    )
    .digest('base64');
  // The nonce is hashed decoded but sent encoded. Getting that backwards is
  // the classic ONVIF authentication failure, and it looks identical to a
  // wrong password from the outside.
  assert.equal(digest, expected);
  assert.ok(header.includes(`<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created>`));
});

test("the device's own clock is read, because ours is not the one that counts", () => {
  const xml = `<tds:GetSystemDateAndTimeResponse><tt:SystemDateAndTime>
    <tt:UTCDateTime>
      <tt:Time><tt:Hour>14</tt:Hour><tt:Minute>5</tt:Minute><tt:Second>9</tt:Second></tt:Time>
      <tt:Date><tt:Year>2026</tt:Year><tt:Month>11</tt:Month><tt:Day>30</tt:Day></tt:Date>
    </tt:UTCDateTime></tt:SystemDateAndTime></tds:GetSystemDateAndTimeResponse>`;
  assert.equal(parseDeviceTime(xml), '2026-11-30T14:05:09.000Z');
  assert.equal(parseDeviceTime('<nothing/>'), undefined);
});

test('a discovery answer yields an address and a readable name', () => {
  const xml = `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope">
   <SOAP-ENV:Body><d:ProbeMatches xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery">
    <d:ProbeMatch>
     <d:Scopes>onvif://www.onvif.org/name/Front%20Door onvif://www.onvif.org/hardware/DS-2CD2042</d:Scopes>
     <d:XAddrs>http://192.168.1.50/onvif/device_service http://[fe80::1]/onvif/device_service</d:XAddrs>
    </d:ProbeMatch>
   </d:ProbeMatches></SOAP-ENV:Body></SOAP-ENV:Envelope>`;

  const [device] = parseProbeMatch(xml);
  assert.equal(device.host, '192.168.1.50');
  assert.equal(device.port, 80);
  assert.equal(device.name, 'Front Door');
  assert.equal(device.hardware, 'DS-2CD2042');
});

test('things that are not cameras are left out of the results', () => {
  // A real answer from a NAS during testing: WS-Discovery is not ONVIF's
  // alone, and plenty of stacks answer a probe for a type they are not.
  const nas = `<d:ProbeMatches xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery">
    <d:ProbeMatch>
      <d:Types>wsdp:Device</d:Types>
      <d:Scopes>http://schemas.microsoft.com/windows/2006/08/wdp/print</d:Scopes>
      <d:XAddrs>http://SevenowaysNAS:5357/5545d299-a657-436c-a96d-54f69100d66e</d:XAddrs>
    </d:ProbeMatch>
   </d:ProbeMatches>`;
  assert.deepEqual(parseProbeMatch(nas), []);

  // A camera identified by its Types, with no onvif:// scope at all.
  const byType = `<d:ProbeMatches xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery">
    <d:ProbeMatch>
      <d:Types>dn:NetworkVideoTransmitter tds:Device</d:Types>
      <d:Scopes></d:Scopes>
      <d:XAddrs>http://192.168.1.51/onvif/device_service</d:XAddrs>
    </d:ProbeMatch>
   </d:ProbeMatches>`;
  assert.equal(parseProbeMatch(byType).length, 1);
});

test('credentials go in and come back out of a URL', () => {
  const plain = 'rtsp://192.168.1.50:554/Streaming/Channels/101';
  const withAuth = withCredentials(plain, { username: 'ad min', password: 'p@ss/word' });
  // Characters that would otherwise break the URL are encoded, which is the
  // reason to do this with URL rather than string concatenation.
  assert.ok(withAuth.includes('ad%20min'));
  assert.ok(withAuth.includes('p%40ss%2Fword'));
  assert.equal(withoutCredentials(withAuth), plain);
});

test('a camera is written clean to config.yaml and secret to config.local.yaml', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-cfg-'));
  const file = path.join(dir, 'config.yaml');
  await writeFile(file, 'port: 8080\ncameras: []\n', 'utf8');

  const result = await addCamera(
    file,
    {
      id: 'front_door',
      name: 'Front Door',
      options: { main: 'rtsp://192.168.1.50:554/main', sub: 'rtsp://192.168.1.50:554/sub' },
    },
    { main: 'rtsp://magpie:hunter2@192.168.1.50:554/main' },
  );

  const tracked = await readFile(file, 'utf8');
  assert.match(tracked, /id: front_door/);
  assert.ok(!tracked.includes('hunter2'), 'the committed file never holds the password');
  // The comments and the untouched keys survive, because the document is
  // edited rather than re-serialised.
  assert.match(tracked, /port: 8080/);
  // Block style, not flow. An empty "cameras: []" is a flow sequence and the
  // YAML library keeps that style for whatever is added to it, which would
  // write the camera as one long bracketed line in a file meant to be edited
  // by hand.
  assert.match(tracked, /\n {2}- id: front_door\n {4}name: Front Door\n {4}options:\n {6}main:/);
  assert.ok(!/cameras:\s*\[/.test(tracked), 'the camera list stays block style');

  const local = await readFile(result.localFile, 'utf8');
  assert.match(local, /hunter2/);
  assert.match(local, /gitignored/, 'a new override file explains itself');

  await assert.rejects(
    () => addCamera(file, { id: 'front_door', options: { main: 'rtsp://x' } }),
    /already in config\.yaml/,
  );
  await assert.rejects(
    () => addCamera(file, { id: 'front door', options: { main: 'rtsp://x' } }),
    /letters, digits/,
  );
});

test('a removed camera leaves neither file holding it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-rm-'));
  const file = path.join(dir, 'config.yaml');
  await writeFile(file, 'port: 8080\ncameras: []\n', 'utf8');

  await addCamera(
    file,
    { id: 'gate', name: 'Gate', options: { main: 'rtsp://h/main' } },
    { main: 'rtsp://u:p@h/main' },
  );
  await addCamera(file, { id: 'shed', options: { main: 'rtsp://h/shed' } });

  await removeCamera(file, 'gate');

  const tracked = await readFile(file, 'utf8');
  assert.ok(!tracked.includes('gate'), 'gone from the tracked file');
  assert.match(tracked, /id: shed/, 'the other camera is untouched');

  // And the credential goes with it: leaving it behind would keep a password
  // on disk for a camera that no longer exists.
  const local = await readFile(path.join(dir, 'config.local.yaml'), 'utf8');
  assert.ok(!local.includes('gate'));
  assert.ok(!local.includes('u:p@h'));

  await assert.rejects(() => removeCamera(file, 'gate'), /is not in config\.yaml/);
});
