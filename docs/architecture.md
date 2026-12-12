# Architecture

Why Magpie is built the way it is. The decisions that were actually load-bearing,
and the ones that were deliberately deferred.

## Two ideas, and why they combine

Magpie rests on two decisions. They address different problems, which is what
makes them combinable without compromise.

**The first is about cost.** Object detection is expensive; motion detection is
nearly free. So you run the cheap thing constantly and the expensive thing only
when the cheap thing says something happened. Much of the rest follows from
that: zones exist so motion you don't care about doesn't trigger inference, and
two-clock retention exists because the system already knows which seconds
mattered.

**The second is about coupling.** A camera platform that knows about camera
brands, detector vendors and smart-home ecosystems becomes unmaintainable. So
the core knows none of it: it hosts plugins and routes events, and a plugin
declares what its devices can do.

In practice this meant the Home Assistant bridges were written without
touching the camera pipeline at all, the detector can be swapped without the
core knowing, and 2.0 could delete the recorder without the rest noticing.

## Flow

```
RTSP substream
      │
      ▼
  ffmpeg ──────────────► RGB24 frames at 640x360, 5 fps
      │                        │
      │                        ▼
      │                  MotionDetector      frame differencing on luma,
      │                        │             masks applied, regions grouped
      │                        ▼
      │                  in a zone?  ──no──► discard
      │                        │yes
      │                        ▼
      │                  ObjectDetector      only now does the GPU wake up
      │                        │
      │                        ▼
      │                  ObjectTracker       per-frame boxes → discrete events
      │                        │
      │                        ▼
      │                  event.new / update / end ──► bus ──► MQTT, UI
      │                                                │
      │                                                ▼
      │                                            snapshot
      │
camera AI ──► Home Assistant ──► detect-reolink ──► event.new ──┐
                                                                │
RTSP main stream                                                ▼
      │                                                 held keyframes
      ▼                                                         │
  ffmpeg -skip_frame nokey ──► 6 frames, 30s ──────────► locate ──► face ──► person
```

Two sources of events, and only one of them is Magpie's own. Since 2.0 the
camera's AI is the default and the branch above it is off unless
`own_detection` is turned on.

## Decisions

### One decode serves motion and inference

The detect pipeline asks ffmpeg for RGB24 at 640x360 and derives luma for
motion in-process. The obvious alternative — one greyscale pipeline for motion
and a separate RGB grab when motion fires — was rejected because the second
decode costs a full RTSP handshake, roughly a second, which is a second of the
event you miss.

640x360 is a deliberate ceiling. The model resizes to its own input size
anyway, so decoding 1080p for detection costs nine times the bandwidth and
memory for no accuracy gain.

### Magpie is not the recorder

Removed in 2.0, after the recorder it replaced turned out to be better at the
job. Two channels of 5120×1920 wrote about 4 GB an hour, filled a 500 GB share,
and then broke detection, snapshots and face recognition with ENOSPC on every
write — a second copy of footage the Reolink was already keeping safely.

What is left is the part no NVR does: deciding who the person is. The design
consequence is that a face must come from a frame held in memory at the moment
of the event, not read back off disk, which is what the warm keyframe reader
below exists for.

### Keyframes are held, not fetched

A main-stream ffmpeg runs with `-skip_frame nokey`, keeping the last six
keyframes for thirty seconds. When an event arrives the frame is already there.

Fetching one on demand costs a full RTSP handshake — a second or more — and by
then the person has walked on; measured, the live grab consistently arrived
after the face had left the frame. Holding frames also means the search can
look at several and take the one the person is actually in, rather than
trusting whichever is nearest the clock.

### Motion updates its background only while quiet

The reference frame follows the live image with an exponential moving average,
but **only when no motion is detected**. Updating during motion would erase the
object being tracked — a person who stops moving would dissolve into the
background within seconds and stop being detected. This is the sort of thing
that works fine in testing and fails exactly when someone is standing still at
your front door.

### The tracker matches on proximity, not just overlap

IOU alone fails for anything moving quickly. Measured on this implementation:
an object travelling more than about half its own width between inference
frames has **zero** overlap with its previous position, and at a detection rate
of a few frames per second a person at a brisk walk does exactly that. Relying
on overlap alone fragmented one person crossing a driveway into three or four
separate events.

So matching falls back to centre distance, bounded by the object's own size,
and additionally requires the candidate to be of similar area. The size check
is what stops two different people in the same region being merged into one
track. Both behaviours are covered by tests, including the negative cases.

### Events are confirmed before they are announced

A track must be seen in `minHits` consecutive frames before it becomes an
event, and survives `TRACK_TIMEOUT_MS` without a sighting before it closes. The
first threshold suppresses single-frame false positives; the second stops a
detector that drops a frame — a person turning sideways, a car behind a pillar
— from shredding one real event into a dozen.

### Inference drops frames rather than queueing them

If a detection is still running when the next frame arrives, the frame is
discarded and a counter incremented. Queueing would build an unbounded backlog
and report detections from seconds ago, which is worse than not reporting them.
The dropped-frame count is surfaced in the UI because it is the honest signal
that `detect.maxFps` is set higher than the hardware can sustain.

### Normalised coordinates everywhere

Every box, zone and mask is 0..1 relative to the frame. Zones survive a
resolution change, a substream swap, or a camera replacement. Storing pixels
would mean every such change silently invalidates the user's carefully drawn
zones, which is a miserable failure because nothing errors — detection just
quietly stops working in the right places.

### Zone membership tests the bottom-centre of a box

Not the centroid. For people and vehicles, the bottom-centre is where the
object meets the ground. A person standing at the edge of a driveway zone
should register as in the driveway, not in whatever is behind their head.

### node:sqlite, not better-sqlite3

Node ships SQLite now, so Magpie has no native build step at all. For software
destined for somebody's home server rather than a controlled container, "npm
install just works, with no compiler" is worth more than the marginal
performance of the native binding.

### DirectML is the Windows default, not CUDA

`onnxruntime-node` bundles DirectML, so any Direct3D 12 GPU is accelerated with
no CUDA toolkit, no cuDNN, and no version matching. CUDA is faster on paper but
needs a native build fetched by a postinstall script plus a matching cuDNN on
the host. Asking for that before the first frame is detected is the wrong
trade; CUDA remains available by setting `providers` explicitly, and is the
default on non-Windows.

### MJPEG for live view, for now

Each frame already decoded for detection is encoded to JPEG and pushed as
`multipart/x-mixed-replace`. It works in every browser with no client player,
no transcode pipeline and no session negotiation. It costs more bandwidth than
fragmented MP4 and carries no audio, so low-latency HLS or WebRTC is the
natural upgrade. Reliability today beat elegance later for a dashboard grid.

Streams are mounted only while a camera tile is visible and online, because
each open stream costs a JPEG encode per frame on the server.

### Config is YAML and stays authoritative

Camera setup belongs in a file you can diff and keep in version control. The
zone editor writes back to `config.yaml` rather than to the database, so what
is in the file is what the system runs. The alternative — zones in SQLite,
cameras in YAML — means two sources of truth and no way to reproduce a setup
from the repository.

Config is also validated per camera rather than wholesale: one typo in one
camera skips that camera with a warning, instead of taking the other five
offline.

### Secrets live in a second, gitignored layer

A file you can commit and a file holding camera passwords cannot be the same
file. So `config.local.yaml` is merged over `config.yaml` before validation,
and is gitignored.

Three decisions inside that merge were not obvious:

- **Cameras match by `id`, not position.** A positional merge would attach the
  driveway camera's password to whichever camera happened to be listed first —
  silently, and with no error anywhere.
- **Lists replace, mappings merge.** Merging a mapping is what lets the local
  file set a single `pincode`. Appending to a list would mean `detect.labels`
  could only ever grow, so narrowing it locally would be impossible.
- **The zone editor edits YAML in place.** It used to re-serialise the whole
  running config, which flattens defaults and both layers into one file. That
  destroyed the user's comments, and once a local layer existed it would have
  copied the pairing code and every camera password out of the gitignored file
  into the tracked one. It now sets just the `zones` key of the one camera that
  changed, in whichever file declares it — and says so when the local file also
  sets zones for that camera, since the save would otherwise appear to work and
  then be silently overridden on restart.

## Failure behaviour

Degradation was designed, not discovered. The system is useful at every level
of brokenness:

| Missing | Result |
| --- | --- |
| ONNX model | Live view and camera detections work; nothing can be located in a frame, so no faces. Logged once with the fix. |
| `onnxruntime-node` | Same, with install instructions. |
| GPU provider | Falls back through the provider list to CPU. |
| MQTT broker | Everything else runs; the bridge says how to configure it. |
| A camera offline | That camera retries with exponential backoff to 30s; others unaffected. |
| ffmpeg absent | Refuses to start, with the path it tried. |
| Port in use | Clear message naming the port, not a stack trace. |
| A plugin throwing in `onLoad` | That plugin is skipped; the rest load. |
| A bus subscriber throwing | Logged; other subscribers still run. |

Three problems were found by actually breaking things rather than by
inspection, and all three are now covered by tests:

Some of these are about subsystems 2.0 removed — recording, clips, segments,
the HomeKit bridge. They are kept because the lesson usually outlived the code.

1. **Port conflict crashed the process** with an unhandled `'error'` event.
   `ws` re-emits the HTTP server's error on the `WebSocketServer` instance,
   where nothing was listening, so handling it on the HTTP server was not
   enough.
2. **Clip extraction silently failed with a relative `dataDir`.** ffmpeg's
   concat demuxer resolves relative paths against the list file's own directory
   rather than the working directory. Segment paths were made absolute.
3. **A pairing code leaked through `/api/config`.** The redaction pattern
   matched `pass`, `secret`, `token` and `key`, but not `pincode`. Redaction
   now also walks nested objects and arrays, which a camera's `streams` list
   would otherwise have bypassed.

The third is the one worth dwelling on: it was not a logic error but a
misjudgement about what counts as a secret, and no amount of testing the
existing rule would have caught it.

Turning detection on for the first time found three more, all in the same
place and all of the same shape — code that trusted a value it should have
measured. Going after the limitation they left behind found three more of
exactly that shape, which is the honest summary of this whole area:

4. **Clip extraction fed ffmpeg the segment still being recorded.** An mp4 has
   no `moov` atom until it is closed, so the concat demuxer read nothing,
   ffmpeg exited 0, and a valid but empty 261-byte mp4 was stored as the event
   clip. 7 of 46 clips were broken this way, and the log said "clip ready" for
   every one. A segment is now treated as readable only once a later segment
   exists, which is proof ffmpeg closed it.
5. **A segment's length was assumed to be `segmentSeconds`.** It is a request,
   not a promise: the muxer can only cut on a keyframe, so a 5s setting
   produced 16.7s segments from a long-GOP source. Clip windows were computed
   against times the footage did not span, and `enforceRetention` had the same
   bug — which is worse, because under-estimating where a segment ends makes
   event footage look ordinary and lose its long retention. Each segment's end
   is now the next segment's start.
6. **Success was judged by ffmpeg's exit code alone.** It exits 0 on an empty
   output, and also on a one-frame output when only the tail of a segment was
   available. Extraction now reads the `mdat` and `mvhd` boxes of what it wrote
   and declines anything empty or under a second, saying which — because a UI
   offering a clip that will not play is worse than one admitting there is no
   clip.

Closing the gap those left — "no clip rather than a late one" — turned out to
mean three more fixes, because each one only exposed the next. The result is
that clip coverage went from 38 of 65 events to 72 of 72.

7. **Waiting for `segmentSeconds` and then cutting did not work**, for the
   reason bug 5 describes: the configured length is not the real one, so the
   sleep expired with the footage still unreadable. Extraction now polls for
   the thing that actually matters — a later segment appearing, which is proof
   the one before it was closed — and only then cuts. `clipReadiness`
   distinguishes *pending* (waiting will fix it) from *absent* (it will not),
   so a window with no footage fails immediately rather than after a timeout.
   Deliberately, the open segment's `endsAt` is ignored while deciding this: it
   is a guess that undershoots, and trusting it is what made extraction give up
   early.
8. **"A later segment exists" is not proof that this one is readable.** ffmpeg
   writes `moov` last, so a segment it was *killed* partway through is
   unreadable forever — and every crash and every restart leaves exactly one.
   A single one of them at the head of a concat list makes the demuxer yield
   nothing, so it emptied clips that had seven good segments behind it.
   `mp4IsComplete` walks the box chain, by seeking rather than buffering
   because `moov` is at the end of the file, and the covering segments are
   filtered through it. The verdict is cached: a file missing `moov` will never
   grow one.
9. **Stream copy cannot start in the middle of a GOP.** The segments carry
   exactly one keyframe, at their start, because that is where the muxer cut
   them — so `-ss 1.744` left no keyframe inside the window and ffmpeg wrote
   an empty file while exiting 0. Before or after `-i` made no difference; the
   frame being asked for does not exist in a copyable form. So the clip now
   starts at the segment boundary and runs to the window's end. The cost is up
   to one segment of extra lead-in, measured at a median of 9.6s — more
   pre-capture than requested, which is the harmless direction to err in, and
   the only alternative is re-encoding.

Two smaller things fell out of the same work. A segment is announced to the
store only once it is closed and readable, so the segments table no longer
records the configured duration and the size the file happened to have while
still growing — both were always wrong. And an event still waiting on an open
segment now gets its clip a minute later instead of never.

### Plugins are told where Magpie is installed

`host.rootDir` exists because the detector used to find the repository by
climbing three directories out of its own storage directory. That works only
while `dataDir` is left at its default — and moving recordings to a bigger disk
is the first thing anyone does. With `dataDir: D:/recordings` the detector
looked for the model in `D:/models` and reported it missing. Install location
and data location are different facts, so the host states both.

## What was deliberately not built

- **Audio and two-way talk.** Needs careful codec negotiation, and declaring
  audio badly is worse than not declaring it at all.
- **ONVIF discovery.** Vendor presets cover most of the benefit for a fraction
  of the work.
- **WebRTC.** Real work, and MJPEG is adequate for a dashboard.
- **Authentication.** Magpie assumes a trusted LAN. Putting it on the internet
  without a reverse proxy doing auth would be a mistake, and shipping a
  half-built login screen would imply otherwise.

## Testing

180 unit tests cover the logic where correctness is subtle and testable without
hardware: polygon containment, IOU, frame reassembly across arbitrary chunk
boundaries, motion detection including masks, tracker lifecycle and its
negative cases, YOLO letterboxing and output decoding, NMS, the geometry that
turns a detector box back into frame coordinates, which held frame covers a
moment, the Home Assistant websocket handshake and its keepalive, the config
override layer, and stream construction. One of them loads every plugin the
way the loader does, which is the test that caught a release shipping a plugin
the loader could not call.

The full pipeline was additionally run end to end against a synthetic camera,
confirming paced ingest at the configured frame rate, motion detection, event
creation with correct coalescing (142 inferences produced one event, not 142),
snapshot writing, MJPEG streaming, and the WebSocket feed.

What tests cannot cover here is anything needing real hardware: a physical
camera of each vendor and an MQTT broker. Those are called out as unverified
in the README rather than implied to work.
