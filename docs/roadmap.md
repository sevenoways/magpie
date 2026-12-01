# Roadmap

Ordered by value for effort, based on what is actually missing after the first
build rather than a feature wishlist.

## Next, and worth doing first

**Verify the bridges against real systems.** The MQTT and HomeKit plugins are
written but untested against a broker and an Apple device. This is the highest
value work available because it either confirms two headline features or finds
the bugs that are certainly in them. Neither needs new design — just a broker
and an iPhone.

**Low-latency live view.** Replace MJPEG with fragmented MP4 over WebSocket
feeding MSE, or go2rtc-style WebRTC. MJPEG works but costs bandwidth, carries
no audio, and the latency is visible. fMP4 is the smaller step: the recording
pipeline already produces h264 that can be fragmented without re-encoding.

**A proper timeline.** Segments and their times are already in the database and
exposed at `/api/cameras/:id/segments`, but nothing in the UI consumes them.
Continuous scrubbing with event markers is the one thing an NVR is expected to
have that Magpie currently does not.

**Frame-exact clip starts.** A clip opens at the boundary of the segment that
contains its pre-capture window, not at the exact requested moment, because
stream copy can only begin on a keyframe and the segment muxer cut these files
precisely at the keyframes. Measured on the test stream, that means up to 17s
of extra lead-in. Trimming closer means re-encoding the first GOP and
concatenating it with the copied remainder — real work, and in exchange for a
few seconds of a clip that is already longer than asked for.

## Worth doing

**HomeKit from inside the add-on.** The add-on runs on Docker's bridge network
and HomeKit announces itself over mDNS, which does not cross it, so pairing
cannot work there as shipped. `host_network: true` fixes it and costs a port
clash with anything else on the machine, which is why it is not the default.
The better answer is an mDNS repeater, or asking the Supervisor for host
networking only when the HomeKit plugin is enabled — neither of which exists
yet.

**Discovery that works inside the app.** Probing a known address is done, and
an NVR's channels come out as separate cameras. The network-wide WS-Discovery
probe is written but useless behind the add-on's network bridge, because
multicast does not cross it. Fixing it means host networking, or asking the
Supervisor for a multicast route — the same problem HomeKit has.

**Hardware decoding.** Motion detection decodes every sampled frame in
software. On a Pi or an N100 with several cameras that is the ceiling, and
VAAPI or V4L2 decode would raise it considerably. It also decides whether the
add-on should ask for `/dev/dri`, which today it does not, because nothing
would use it.

**Snapshot-based detection for stationary objects.** Motion-gated detection
cannot see something that arrives and then stays still, because the background
model absorbs it. A periodic unconditional inference — once a minute, say —
would catch a parked car or a left parcel. Every motion-gated system has this
blind spot; it is the cost of the gating.

**Better model support.** The YOLOv8 decoder is hard-coded. Supporting YOLOX
and RTMDet properly matters for licensing reasons as much as accuracy, since
both are Apache-2.0 while YOLOv8 is AGPL.

**Per-zone detection settings.** Zones currently filter which labels count.
Letting each zone set its own `minScore` and `minArea` would help where one
camera covers both a near doorway and a distant street.

## Later

- **Audio**, including detection of specific sounds. Substantial work, and the
  main source of HomeKit streaming complexity.
- **Two-way talk** for doorbell cameras.
- **PTZ control** — the `PanTiltZoom` interface is defined in the SDK but no
  plugin implements it.
- **Authentication and TLS.** Required before Magpie is exposed beyond a trusted
  LAN. Currently the honest answer is "put it behind a reverse proxy".
- **Licence-plate recognition.** Carries the same privacy and, in some
  jurisdictions, legal implications as faces did. Worth building deliberately,
  with the implications documented, rather than because the models exist.
  (Face recognition is now built, opt-in and local — see the README.)
- **Multi-node.** One machine recording, another doing inference.

## Explicitly not planned

**A cloud service.** The whole point is that nothing leaves the machine.

**Re-encoding by default.** Stream copy is why recording is nearly free. Any
feature that requires a re-encode of the recording path should be opt-in and
loudly labelled.

**A second config source.** `config.yaml` is authoritative. Settings that live
only in a database would make a setup impossible to reproduce from the
repository.
