# Roadmap

Ordered by value for effort, based on what is actually missing after the first
build rather than a feature wishlist.

## Next, and worth doing first

**Faces at a distance.** The measured limit: a person across the road is about
2% of the frame wide, which leaves a face around 37 pixels — below the floor,
and correctly discarded. Either a second, tighter camera at the door, or a
face model that works at that scale. Worth knowing which before building.

**Night faces.** At close range the IR illuminator overexposes a face while the
rest of the frame exposes correctly, so a correctly framed head arrives flat
white. The fix is probably on the camera — exposure, IR brightness, or a dusk
switch to colour under the porch light — rather than in Magpie.

**Verify the MQTT bridge against a real broker.** Written, never run against
one. It is how a recognised face is supposed to reach Home Assistant, so it is
the gap between "Magpie knows who that is" and "the house knows".

**Low-latency live view.** Replace MJPEG with fragmented MP4 over WebSocket
feeding MSE, or go2rtc-style WebRTC. MJPEG works but costs bandwidth, carries
no audio, and the latency is visible.

## Worth doing

**Discovery that works inside the app.** Probing a known address is done, and
an NVR's channels come out as separate cameras. The network-wide WS-Discovery
probe is written but useless behind the add-on's network bridge, because
multicast does not cross it. Fixing it means host networking, or asking the
Supervisor for a multicast route.

**Hardware decoding.** Motion detection decodes every sampled frame in
software. On a Pi or an N100 with several cameras that is the ceiling, and
VAAPI or V4L2 decode would raise it considerably. It also decides whether the
add-on should ask for `/dev/dri`, which today it does not, because nothing
would use it.

**Better model support.** The YOLOv8 decoder is hard-coded. Supporting YOLOX
and RTMDet properly matters for licensing reasons as much as accuracy, since
both are Apache-2.0 while YOLOv8 is AGPL.

**Zones over camera detections.** Zones filter Magpie's own detections, which
2.0 turns off by default. Applying them to the box `locate()` finds instead
would answer the live complaint: the camera's person sensor fires for people
across the road, and there is currently no way to say "only the drive".

## Later

- **Audio**, including detection of specific sounds.
- **Two-way talk** for doorbell cameras.
- **PTZ control** — the `PanTiltZoom` interface is defined in the SDK but no
  plugin implements it.
- **Authentication and TLS.** Required before Magpie is exposed beyond a trusted
  LAN. Currently the honest answer is "put it behind a reverse proxy".
- **Licence-plate recognition.** Carries the same privacy and, in some
  jurisdictions, legal implications as faces did. Worth building deliberately,
  with the implications documented, rather than because the models exist.
  (Face recognition is now built, opt-in and local — see the README.)
- **Multi-node.** One machine watching cameras, another doing inference.

## Explicitly not planned

**A cloud service.** The whole point is that nothing leaves the machine.

**Becoming an NVR again.** 2.0 removed continuous recording deliberately. A
recorder already exists in most installations and does the job better; Magpie's
copy filled a 500 GB share and broke everything downstream with ENOSPC. Storing
footage is not a feature this project is missing.

**A second config source.** `config.yaml` is authoritative. Settings that live
only in a database would make a setup impossible to reproduce from the
repository.
