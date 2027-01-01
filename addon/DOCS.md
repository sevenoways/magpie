# Magpie NVR

Magpie recognises faces on cameras your NVR already records, and tells Home
Assistant who it saw. It keeps no footage of its own. This add-on packages it
for Home Assistant OS and Supervised installs.

## Before you start

Two things are worth knowing up front, because neither is obvious from the
add-on store.

**Add-ons need a Supervisor.** If you run Home Assistant Container or Core
there is no add-on store on your system. Run Magpie as a plain Docker container
instead (`docker build -f addon/Dockerfile -t magpie .`) and point its MQTT
plugin at your broker — the Home Assistant entities arrive the same way.

**Your cameras must be reachable from the add-on**, which shares the host's
network stack through a bridge. Cameras on an isolated VLAN that Home Assistant
cannot reach will not work here either.

## Installing

### From this add-on repository

GitHub Actions builds both architectures on every push to main and publishes
them to GHCR, which is what `image:` in `config.yaml` points at. To add the
repository:

1. **Settings → Apps → Install app**, which opens the app store.
2. **Menu → Repositories** — the overflow menu on that page, not the install
   dialog in front of you.
3. **Add**, paste the URL under **URL**, and **Add** again.

Magpie then appears in the store like anything else, pulling an image in a
minute rather than compiling TypeScript on your Raspberry Pi for twenty.

Add it in the **Apps** page, not the **Marketplace**. The Marketplace is the
former HACS and handles integrations, cards and themes; handed this URL it
answers "holds apps, the Marketplace does not install apps", which is correct
and means you want the Apps page. Before Home Assistant 2026.2 apps were called
add-ons, and the path was **Settings → Add-ons → Add-on store → ⋮ →
Repositories**.

Two things have to be true for that to work, and both are true as published:
the repository is public, and so are the `magpie-amd64` and `magpie-aarch64`
packages, which the Supervisor pulls anonymously. If you fork this and your
packages come out private, open each one under **Packages** on your GitHub
profile and change its visibility once.

The image is around 350 MB compressed on aarch64 and 590 MB on amd64 — the
difference is the GPU execution providers that ship inside onnxruntime-node for
x86, which Magpie does not use yet. Budget for the download on a slow
connection.

### Building it yourself

The Supervisor builds an add-on using the add-on's own folder as the Docker
build context, which cannot reach the source code sitting beside it in the
repository. So pack a self-contained folder first:

```
npm install
npm run addon:pack
```

Copy `dist-addon/magpie` into the `addons` share of your Home Assistant machine
(`\\homeassistant\addons\` over Samba, or `/addons/` on the box itself), then
reload the add-on store. Magpie appears under **Local add-ons**. Comment out the
`image:` line in `config.yaml` first, or the Supervisor will pull instead of
building what you just packed. The first build takes a while: it compiles
TypeScript, builds the web UI and downloads the detector weights.

## First start

Magpie writes a starter configuration to `/addon_config/config.yaml` inside
the container and tells you so in the log. On your Home Assistant machine that
is under `/addon_configs/`, in a folder named for the installation: installed
from this repository it is `<hash>_magpie`, where the hash identifies the
repository, and `local_magpie` only if you installed the packed folder
yourself. Look in `/addon_configs/` rather than typing the name — the **File
editor** add-on and the `addon_configs` Samba share both reach it. Add your
cameras and restart:

```yaml
cameras:
  - id: front_door
    name: Front Door
    options:
      main: rtsp://192.168.1.50:554/stream1
```

Or skip the file entirely: open the dashboard and use **Add a camera**. Give
it the address of a camera or NVR and Magpie asks the device over ONVIF what it
carries, then writes both files for you — a recorder answers with one entry per
channel. **Scan network** is there too, but multicast does not cross the app's
network bridge, so inside Home Assistant it usually finds nothing; the address
always works.

Put the passwords in `config.local.yaml`, beside it in that same folder
(`/addon_config/config.local.yaml` as the container sees it), rather than in
`config.yaml`: the two are merged, cameras matched by `id`, and keeping them
apart means you can back up or share your real configuration without leaking
credentials.

```yaml
cameras:
  - id: front_door
    options:
      main: rtsp://user:password@192.168.1.50:554/stream1
```

## Options

| Option | What it does |
| --- | --- |
| `data_dir` | Where the stills and the event database go. Defaults to `/media/magpie`; `/share/magpie` keeps them out of Home Assistant's media browser. |
| `log_level` | `debug` when a camera will not connect — it logs the exact ffmpeg invocation. |
| `retain_event_days` | How long an event, and the still saved with it, is kept. A few kilobytes each, so a generous window costs almost nothing. |
| `own_detection` | Magpie's own detector, on the camera's sub stream. Off: the camera's AI decides, which is both sooner and better. Turn it on only for a camera with no detection of its own. |
| `camera_detections` | Listen to your cameras' own person and vehicle sensors through Home Assistant. |
| `camera_sensors` | Which sensor belongs to which camera, as `camera_id=binary_sensor.x`, comma separated. |
| `floodlights` | A light to switch on when somebody is detected there after dark, as `camera_id=light.x`, comma separated. Empty means nothing is ever switched. |
| `floodlight_seconds` | How long to hold that light on after the last person seen. |
| `floodlight_cooldown_seconds` | The least quiet time between one hold and the next, so a cat cannot strobe the drive all night. |
| `max_unknown` | How many unnamed faces to keep. Default 40, ceiling 2000. |
| `heap_mb` | Megabytes of heap Magpie may use. 0 works it out from the machine. Raise it only to ride out a "Reached heap limit" abort loop, which is a bug worth reporting rather than configuring around. |

Everything else — motion thresholds, which labels to detect, retention, zones —
lives in `config.yaml`, because an add-on options schema cannot express a zone
polygon or a per-camera override.

## Home Assistant entities

If the Mosquitto broker add-on is running, Magpie finds it through the
Supervisor at every start. You get a motion sensor and a detection sensor per
camera by discovery, with no YAML in Home Assistant itself.

On a fresh install it also writes those credentials into `config.local.yaml`,
once, and after that the file is yours. If the file already existed — which it
does as soon as you put a camera password in it — nothing is written to it, and
the broker is read from the Supervisor each start instead. Either way a broker
you install later is picked up on the next restart.

To use a broker that is not an add-on, put it in `config.local.yaml`:

```yaml
plugins:
  mqtt-ha:
    url: mqtt://192.168.1.10:1883
    username: magpie
    password: ...
```

A `url` set there always wins over the one the Supervisor offers.

### What you get per camera

| Entity | What it is for |
|---|---|
| `binary_sensor.<camera>_motion` | Something moved |
| `binary_sensor.<camera>_person_detected` | and the camera thinks it was a person |
| `binary_sensor.<camera>_<label>_detected` | car, dog, bicycle and the rest |
| `sensor.<camera>_last_person` | **who** was last recognised here |
| `event.<camera>_face` | fires on every face, named or not |
| `sensor.<camera>_status` | online or not (diagnostic) |

`sensor.<camera>_last_person` holds the name, or `Stranger` when the face
matched nobody. (`Stranger` rather than `Unknown`, because Home Assistant
already uses `unknown` for an entity it has no value for, and an automation
could not otherwise tell "nobody I know" from "nothing has happened yet".) Its attributes carry `confidence` (0-100), `known`,
`event_id` and `at`. It is retained, so it still reads correctly after Home
Assistant restarts.

Use `event.<camera>_face` to trigger on, not the sensor. A sensor only fires
an automation when its state *changes*, and the same person arriving twice in
a row does not change it — so the second arrival would notify nobody.

```yaml
automation:
  - alias: Who is at the front door
    triggers:
      - trigger: state
        entity_id: event.rln8_410_channel_1_face
    actions:
      - action: notify.mobile_app
        data:
          message: >-
            {% set a = trigger.to_state.attributes %}
            {{ a.name }} at the front door
            {%- if a.confidence %} ({{ a.confidence }}% match){%- endif %}
```

The confidence is worth keeping in the message. A match at 47% and a match at
95% are not the same claim, and a notification that renders them identically
invites you to trust both equally.

The name arrives about three seconds after the camera triggers, because the
face is only looked for once the person has been located. If you want an
instant alert as well, trigger that one on `person_detected` and treat the
named one as the answer that follows.

## Updates

The **System** tab has a **Check for updates** button. It asks GitHub for the
latest published version and compares it with the running one — once, when you
press it. Magpie never checks on its own, and `updates.enabled: false` in
`config.yaml` removes the button's ability to check at all.

A version shown here is one whose images are already in the registry for every
architecture, so an update offered is an update that can be installed.

It only tells you. Installing is Home Assistant's job: **Settings → Apps →
Magpie NVR → Update**. Doing it from inside Magpie would mean holding
permission to update the thing supervising it, which is more authority than a
camera recorder should have.

If Magpie says a new version exists and Home Assistant offers no update, the
Supervisor is holding an older copy of the repository. **Settings → System →
Updates** and its refresh button force it to look again — that works when
"Check for updates" in the app store does not.

## Naming people

Magpie can put names to the faces its cameras see. It is **off by default**,
and that is not a formality.

Object detection records that *a person* was in the driveway. Face recognition
records *who*, and the list it builds includes visitors, neighbours and
passers-by who never agreed to be in it. In some places that carries legal
weight as well as the obvious moral one. So you switch it on deliberately:
**Settings → Apps → Magpie NVR → Configuration → face_recognition**, then
restart the app.

The **People** tab appears once it is on.

Everything stays on this machine. Faces become 128 numbers stored in the
add-on's own folder, nothing is uploaded anywhere, and any person or any
waiting face can be deleted permanently.

How it works: when an event is recorded for a person, the snapshot is checked
for faces. A face it recognises is logged with a name. One it does not is kept
as a small crop you can name later — at which point that face becomes the
first example of that person. Later sightings in different light or at
different angles are added as further examples, up to a dozen, because one
photograph is one angle on one day.

It runs on event snapshots, not on every frame: two models five times a second
on a Raspberry Pi would cost more than the rest of the system together.

Settings worth knowing:

| Setting | What it does |
| --- | --- |
| `enabled` | Off unless `true`. |
| `threshold` | How alike two faces must be to count as the same person. Default 0.45. Lower names more people and names some of them wrongly. |
| `minScore` | How sure the detector must be that something is a face at all. Default 0.6. |
| `maxUnknown` | How many unnamed faces to keep. Default 40, ceiling 2000. |

The threshold deliberately sits above the model's own benchmark figure of
0.363, because greeting a stranger by a household member's name is worse than
saying nothing.

`maxUnknown` is a disk budget as much as a list length: two pictures are kept
per face, the crop and the scene it came from. Forty is about as many
strangers as anyone will work through in one sitting, which is why it is the
default. Raising it is worth doing before scanning stored footage, because a
scan can turn up more faces at once than a day of live detection does — and
worth putting back afterwards, since the cap applies every time a face is
added, so a list that has grown past a lowered cap is trimmed on the next
detection rather than at some later tidy-up.

## What does not work yet

**Hardware decoding.** Magpie decodes in software today. Giving the container
`/dev/dri` would do nothing yet, so the add-on does not ask for it.

**Authentication on the direct port.** Through the sidebar panel you are behind
Home Assistant's login. The optional `8099/tcp` port is not: Magpie has no
users or passwords of its own. Leave it closed unless you are on a network you
trust completely.

## Putting footage on a NAS

Set `data_dir` to a path on the share. A network share added under **Settings
→ System → Storage** with usage **Share** appears to this app as
`/share/<name>`, and one added with usage **Media** as `/media/<name>`; the
difference that matters is that only `/media` shows up in Home Assistant's own
media browser.

The database stays on local disk regardless — SQLite's locking is unreliable
over SMB and NFS, and a database lost to a network hiccup takes every event
with it, while the stills are ordinary files that survive almost anything.

Changing `data_dir` starts a fresh database: the old events are not migrated,
and the old stills stay where they were. Magpie notices — the **System** tab
then offers to remove the previous directory, and reports how much that frees.
It will only ever remove the directory it recorded for itself, only the
directories it created, and only when nothing else is in there.

## Storage

Magpie keeps no footage — your NVR is the recorder — so what it stores is one
still per event plus the database, swept hourly. That is megabytes, not
gigabytes, and an SD card will take it comfortably.

Before 2.0 Magpie recorded continuously, and two channels of a 5120×1920
recorder wrote about 4 GB an hour. If you are updating from 1.x, the old
`recordings` and `clips` directories under `data_dir` are no longer touched or
pruned: delete them yourself once you are happy with the update.
