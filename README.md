# Magpie

A local-first NVR and camera integration platform. Motion-gated AI object
detection, 24/7 recording with object-aware retention, a plugin core, and
bridges to Home Assistant and HomeKit.

Built on two ideas that turn out to be orthogonal — spend compute only when
something cheap says to, and keep the core ignorant of everything specific:

| Recording and detection | Core and plugins |
| --- | --- |
| Cheap motion detection gates expensive inference | A thin core that only hosts plugins and an event bus |
| Zones and masks, so a passing car isn't an event | Typed device interfaces, so the core knows nothing about camera brands |
| Two-clock retention: short for all footage, long for events | Bridges to other ecosystems as plugins, not core features |
| Review events, don't scrub hours of video | Hot-reloadable plugins written in one language |
| Record by stream copy — never re-encode | One pairing covers every camera |

Everything runs on your own machine. Nothing is sent anywhere, with one
exception you control: pressing **Check for updates** on the System tab asks
GitHub what the latest published version is. There is no timer behind it, and
`updates.enabled: false` removes it entirely.

## Status

Version 1.0, which here means it runs a household's cameras rather than that
everything in it is proven. Honest summary:

- **Verified on real hardware.** A Reolink RLN8-410 recorder: ONVIF discovery
  found it from one address and turned four profiles into two cameras, each
  recording its 5120×1920 main stream while detection runs on the 1920×720
  substream. Motion gating, YOLOv8 detection, event tracking, snapshots,
  continuous recording, clip extraction and playback all work against it, on a
  Raspberry Pi 5, with footage on a NAS and the database on local disk. The
  Home Assistant add-on is installed and running there, live view included.
- **Verified, but not against a camera.** Face recognition: both models run,
  faces are found in photographs at the right place, the same face under
  different light and scale scores 0.96 while two different people score 0.24,
  and naming, matching and forgetting work against a running server. Faces are
  looked for in the recording rather than only in the snapshot — a snapshot is
  the 640-wide detection frame, so on a 5120-wide camera anyone a few metres
  away has a face four pixels across, and a scan of 129 real snapshots found
  nothing at all. Cutting the person out of the recorded segment at full
  resolution is checked end to end against real files, but what has not
  happened yet is a real person walking past a camera and arriving in the
  People tab — the parts are tested, the join is not.
- **Implemented, not verified.** The Home Assistant MQTT bridge (no broker was
  available), HomeKit (unpaired, and it needs host networking to announce
  itself at all), the RTSP vendor presets for brands other than Reolink, and
  the network-wide ONVIF scan, which cannot work inside the add-on because
  multicast does not cross a container bridge.
- **Not built.** Audio, two-way talk, PTZ, licence-plate recognition,
  low-latency WebRTC or HLS live view, hardware-accelerated decoding, and
  authentication of its own. See [docs/roadmap.md](docs/roadmap.md).

112 unit tests pass, over the parts where being wrong is invisible: clip
boundaries and mp4 integrity, ONVIF parsing and channel grouping, the MJPEG
splitter, face decoding and matching, which recorded segment covers a moment,
what event deletion removes, path safety for the cleanup and for the files
deletion unlinks, and version comparison.

### Security posture

Magpie has **no authentication**. It assumes a trusted LAN. Do not expose port
8080 to the internet without a reverse proxy handling auth and TLS.

Secrets belong in `config/config.local.yaml`, which is gitignored — see
[Keeping secrets out of git](#keeping-secrets-out-of-git). Wherever they are
configured, camera passwords, the MQTT password, the HomeKit pairing code, and
credentials embedded in stream URLs are redacted from `/api/config` before it
reaches a browser, and stripped from log lines. The
pairing code counts as a secret: anyone holding it can pair with the bridge and
view every camera on it.

## Requirements

- **Node.js 22+** (developed on 24)
- **ffmpeg** on `PATH`, or set `ffmpegPath` in the config
- A GPU is optional but strongly recommended for detection. On Windows,
  DirectML is bundled with `onnxruntime-node`, so any Direct3D 12 GPU is
  accelerated with no CUDA toolkit to install.

## Quick start

```powershell
npm install
```

```powershell
npm run build
```

Generate a synthetic camera so you can see it work before touching real
hardware:

```powershell
npm run testcam:make
```

```powershell
npm run dev
```

Then open <http://localhost:8080>.

The shipped `config/config.yaml` already points at the synthetic camera, so you
should see a live tile, motion flagging, and segments accumulating under
`data/recordings/`.

### Adding a real camera

The short way is to let the camera tell you. Open the dashboard, put the
address of a camera or NVR into **Add a camera**, and Magpie asks it over
ONVIF what it carries:

- a camera answers with its streams, and Magpie pairs the largest to recording
  and the smallest to detection, which is the setting that matters most for CPU
  and the one people most often get wrong;
- an NVR answers with one profile per channel, so one address can yield eight
  cameras at once, correctly separated.

What it writes is an ordinary `camera-rtsp` entry — nothing ONVIF-specific
survives into the config — with the clean URLs in `config.yaml` and the
credentialed ones in `config.local.yaml`. Cameras are built at startup, so
restart to begin recording.

**Scan network** sends a WS-Discovery probe, which finds devices without an
address, but multicast does not cross a container network bridge: inside the
Home Assistant app it usually finds nothing even when cameras are there. Typing
the address always works.

A camera or NVR on a different subnet from Home Assistant will record perfectly
well, but every frame then crosses a router, and the cameras go dark together
the day that routing changes. [docs/moving-the-nvr.md](docs/moving-the-nvr.md)
walks through moving one onto the same network, and what to check if you would
rather leave it where it is.

ONVIF often needs its own account on the camera rather than the one you use for
the web page, and a camera whose clock has drifted will reject the credentials
(Magpie reads the device's own clock first to avoid that).

#### By hand

Edit `config/config.yaml`. Either give the stream URLs directly:

```yaml
cameras:
  - id: driveway
    name: Driveway
    options:
      main: rtsp://user:pass@192.168.1.50:554/Streaming/Channels/101
      sub: rtsp://user:pass@192.168.1.50:554/Streaming/Channels/102
```

…or name a vendor preset and let Magpie build them:

```yaml
cameras:
  - id: driveway
    name: Driveway
    options:
      host: 192.168.1.50
      username: admin
      password: secret
      preset: hikvision
```

Presets: `hikvision`, `dahua`, `amcrest`, `reolink`, `unifi`, `tapo`, `wyze`,
`generic`. If yours isn't listed, set `mainPath` and `subPath` explicitly.

**Give Magpie the substream for detection if your camera has one.** Running
inference on a 4K main stream costs enormously more and detects nothing extra,
because the model downscales to its own input size regardless.

### Enabling object detection

Detection needs an ONNX model in `models/`:

```powershell
npm run model:fetch -- --yolov8n
```

That downloads yolov8n and checks it against a pinned SHA-256 before putting it
anywhere Magpie will load it. The checksum is the point of the command: a model
is code that runs in a process watching your house, and Ultralytics publishes
PyTorch weights rather than ONNX, so the file has to come from a mirror. A
mismatch discards the download and tells you, rather than leaving a model
behind.

Export it yourself instead if you prefer — the only fully reproducible route,
though it installs torch:

```powershell
pip install ultralytics; yolo export model=yolov8n.pt format=onnx opset=12 imgsz=640
```

Either way, drop `yolov8n.onnx` into `models/` and restart.

Measured on a GTX 1660 with the bundled DirectML provider: **11ms per frame**,
against 65ms on the CPU. Both produce identical detections, so the GPU buys
throughput rather than accuracy — about 90 inferences a second against 15.

> **Licensing matters here.** Ultralytics YOLOv8 is **AGPL-3.0**, not a
> permissive licence. Fine for personal use at home; incompatible with shipping
> Magpie inside a closed product. Permissively licensed alternatives that export
> to ONNX and work with this decoder are YOLOX and RTMDet, both Apache-2.0.
> Magpie's own code is MIT.

Without a model, Magpie still runs: you get motion detection, recording and live
view, just no object labels.

### Testing the event pipeline without a model

Set `plugins.detect-demo.enabled: true` in the config. A synthetic detector
reports fabricated detections on a timer, which exercises events, snapshots,
clips, MQTT and HomeKit end to end. It logs a warning while active, and should
never be left on in a real installation.

## Home Assistant

Point the MQTT plugin at your broker:

```yaml
plugins:
  mqtt-ha:
    url: mqtt://homeassistant.local:1883
    username: magpie
    password: changeme
```

Entities appear in Home Assistant on their own through MQTT discovery — no YAML
on the HA side. Per camera you get a motion sensor, one occupancy sensor per
tracked label, a status diagnostic, and a JSON event topic
(`magpie/<camera>/events`) carrying label, score and zones together. That last
one is usually what you want for automations: it lets a template act on
"person in driveway" directly instead of correlating separate entities.

## Running as a Home Assistant add-on

Magpie ships as an add-on, which is the shortest path if you run Home Assistant
OS or Supervised: the dashboard lands in the sidebar behind Home Assistant's own
login, the broker is wired up for you, and clips show in the media browser.

Add this repository from the app store: **Settings → Apps → Install app**, then
**Menu → Repositories → Add**, and paste the URL there. Magpie then appears in
the store. GitHub Actions publishes the images, so the Supervisor pulls one
rather than compiling TypeScript on your Raspberry Pi.

Not the Marketplace: that is the former HACS, and it installs integrations and
dashboard cards, not apps. Pasting this URL there is refused with "holds apps,
the Marketplace does not install apps", which is the dialog correctly telling
you to use the other one. On Home Assistant before 2026.2, apps were called
add-ons and the same URL goes in **Settings → Add-ons → Add-on store → ⋮ →
Repositories**.

To build it yourself instead, pack a self-contained add-on folder and drop it in
the `addons` share:

```powershell
npm run addon:pack
```

The Supervisor builds an add-on with the add-on's own folder as the Docker build
context, so a folder holding just `config.yaml` and a `Dockerfile` cannot reach
the source beside it in this repository. That is what the packer exists for, and
why installing from a repository URL needs a published image.

Two settings come from the add-on options — where footage goes and how loud the
log is — and everything else stays in `config.yaml`, in this app's own folder
under `/addon_configs/` on the host. An options schema cannot express a zone
polygon.

Running Home Assistant Container or Core instead? There is no Supervisor and so
no add-on store. Build the same image by hand and point it at your broker:

```powershell
docker build -f addon/Dockerfile -t magpie .
```

The honest caveats, in full, are in [addon/DOCS.md](addon/DOCS.md): HomeKit
pairing needs host networking and so is off, the optional direct port has no
authentication of its own, and decoding is in software today.

## Naming people

Off by default, and deliberately so: recognising *who* rather than *that
someone* builds a list including visitors who never agreed to be in it.

```yaml
plugins:
  recognise-faces:
    enabled: true
```

Event snapshots of people are checked for faces. Known faces are logged by
name; unknown ones are kept as crops you can name from the dashboard, and
naming one teaches it that person. Everything stays on the machine — a face
becomes 128 numbers in the plugin's own folder, and any person can be deleted.

Two small models do the work, both from OpenCV's zoo under permissive
licences: YuNet finds faces (232 kB), SFace turns one into numbers (38 MB).
Measured on the test images: the same face under different light and scale
scores 0.96, two different people score 0.24, and the threshold sits at 0.45 —
well above the model's own benchmark figure, because naming a stranger wrongly
is worse than naming nobody.

## HomeKit

```yaml
plugins:
  homekit:
    enabled: true
    pincode: XXX-XX-XXX   # eight digits of your own, as 123-45-678
    hardwareEncoder: nvenc
```

Disabled by default because publishing a bridge announces itself on your local
network, which should be a deliberate choice. Cameras appear as one bridge, so
a single pairing covers all of them.

There is no default pairing code. Magpie refuses to publish the bridge until you
set one, and rejects the runs HomeKit itself forbids, because a code shipped in
the repository would be the same in every copy — and holding it is enough to
pair and watch every camera. Motion sensors and snapshots are the solid
part; live streaming is implemented but unverified against a real Home app.

## Configuration

Cameras inherit the top-level `motion`, `detect` and `record` blocks and
override individual keys. The settings that actually matter:

| Setting | What it does |
| --- | --- |
| `motion.minMagnitude` | Fraction of frame that must change. The knob that stops a swaying tree waking the GPU all night. |
| `motion.threshold` | Per-pixel delta that counts as change. Raise it if night-time sensor grain triggers motion. |
| `detect.motionGated` | Only infer while something moves. The single biggest performance decision. |
| `detect.maxFps` | Caps inference during sustained motion. |
| `record.retainDays` | How long all footage is kept. |
| `record.retainEventDays` | How long footage overlapping an event is kept. |
| `record.preCapture` | Seconds before an event to include in its clip. Why a clip shows someone walking up, not just standing there. |

A clip opens at the start of the segment holding its pre-capture window rather
than at the exact second, so `preCapture` is a floor and you will usually get
more. Stream copy can only begin on a keyframe, and the segment files carry one
at their start and nowhere else; cutting closer would mean re-encoding, which
Magpie does not do. Expect up to one segment of extra lead-in.

Zones and masks use normalised 0..1 coordinates, so they survive a resolution
change. Draw them in the **Zones** tab and they are written back to
`config.yaml`, which stays the single source of truth.

### Keeping secrets out of git

`config.yaml` is meant to be committed. Camera passwords, the MQTT password and
the HomeKit pairing code are not. So anything in `config/config.local.yaml` is
merged over `config.yaml` at startup, and `*.local.yaml` is gitignored.

```yaml
# config/config.local.yaml — never committed
plugins:
  homekit:
    pincode: 842-19-736
cameras:
  - id: driveway
    options:
      password: the-real-password
```

Put only the keys you are changing in it. Mappings merge, so a `pincode` here
leaves the rest of the `homekit` block alone, and a camera needs only its `id`
plus the keys you are overriding — **cameras are matched by id, not by
position**, so the order in the two files is irrelevant.

Two deliberate rules. Lists replace rather than append, because otherwise you
could never shorten `detect.labels` from the local file. And the zone editor
edits only the `zones` key of the one camera it changed, in place, so it
preserves your comments and can never copy a secret out of the local file into
the tracked one. Magpie logs which paths the local file overrode, never their
values.

## Architecture

```
                 ┌──────────── plugins (discovered from plugins/) ───────────┐
                 │  camera-rtsp   detect-onnx   mqtt-ha   homekit   demo     │
                 └───────┬──────────────┬───────────┬─────────┬──────────────┘
                         │ VideoCamera  │ Object-   │ Bridge  │ Bridge
                         │              │ Detector  │         │
   cameras ──► ffmpeg ──► motion gate ──► inference ──► tracker ──► events
                 │  (one cheap decode)   (only when    (one event   │
                 │                        moving)      per object)  │
                 └──► ffmpeg stream copy ──► segments ──► clips ◄────┘
                                                │
                                      SQLite (node:sqlite)
                                                │
                                   HTTP + WebSocket API ──► web UI
```

Full reasoning in [docs/architecture.md](docs/architecture.md).

## Layout

```
packages/sdk        Types and plugin contract. Depends on nothing.
packages/pipeline   ffmpeg supervision, motion, tracking, recording.
packages/core       Event bus, config, plugin host, store, HTTP/WS API.
packages/web        React + Vite dashboard.
plugins/*           Each a self-contained plugin discovered at startup.
tests/              Unit tests over the pipeline logic and the web URL helpers.
addon/              Home Assistant add-on: image, options schema, run script.
.github/workflows/  CI, and the add-on image build.
config/config.yaml  Your configuration. Committed.
config/config.local.yaml  Secrets, merged over the above. Gitignored.
data/               Recordings, clips, snapshots, database. Gitignored.
models/             ONNX models. Gitignored.
```

## Commands

```powershell
npm test
```

```powershell
npm run typecheck
```

```powershell
npm run web:dev
```

```powershell
npm run addon:pack
```

`web:dev` runs Vite on port 5273 with hot reload, proxying the API to 8080 —
use it alongside `npm run serve` when working on the UI.

## Writing a plugin

A directory under `plugins/` with a `package.json` carrying a `magpie.plugin`
entry is discovered automatically. Export a factory as default:

```ts
import { DeviceInterface, type PluginHost, type MagpiePlugin } from '@magpie/sdk';

class MyPlugin implements MagpiePlugin {
  readonly id = 'my-plugin';
  readonly name = 'My Plugin';

  async onLoad(host: PluginHost): Promise<void> {
    host.on('event.new', (event) => {
      host.log.info(`${event.label} on ${event.cameraId}`);
    });
    host.registerDevices([
      { id: 'thing', name: 'Thing', interfaces: [DeviceInterface.MotionSensor] },
    ]);
  }
}

export default function createPlugin(): MagpiePlugin {
  return new MyPlugin();
}
```

The core never learns your plugin exists at compile time. It declares which
interfaces its devices implement, and the pipeline and UI adapt.

## Licence

MIT. Note that models you supply carry their own licences — see the detection
section above.
