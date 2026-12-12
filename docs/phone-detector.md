# Running the detector on a phone

Whether an old Honor 50 can do Magpie's object detection, and how we would
find out cheaply.

The phone never sees a lens. Frames come from the PoE cameras as they do
today; the phone only does the thinking and hands back boxes.

## The constraint this is meant to lift

Not throughput. Magpie keeps up. The sub streams are what make the detect
pipeline fall behind, and that is a Reolink problem a faster chip does not
touch.

What compute limits is **how hard Magpie is allowed to look**. From the
evening of 12 December 2026:

```
19:38:04.952  detect-reolink: the camera saw a person on rln8-410-ch1
19:38:06.857  recognise-faces: looked at 3 held frame(s) and found no person above 0.5
19:38:06.858  recognise-faces: no box on c47a85a4-…, so there is nowhere to crop
```

Three frames, 1.9 seconds — about 635 ms per frame for one person detection
at 640×640 on the Pi 5's CPU. That cost is why `LOCATE_FRAMES` is 3
(`plugins/recognise-faces/src/index.ts:213`). Three is not a considered
number; it is what fits before the answer stops being useful. Twenty frames
would be thirteen seconds.

That evening, three events in a row found nobody across three frames each,
and each one fell back to a picture of an empty driveway. The warm reader was
holding six frames at the time (`KEEP_FRAMES = 6`, `warm.ts:81`) and the
locate pass looked at half of them.

So the question the phone answers is: **if looking were nearly free, would
Magpie find the people it is currently missing?** If the answer is no, none
of the rest of this is worth building.

## The seam already exists

A detector is a device implementing a two-method interface
(`packages/sdk/src/interfaces.ts:83`):

```ts
export interface ObjectDetector {
  getSupportedLabels(): Promise<string[]>;
  detect(input: ObjectDetectorInput): Promise<ObjectDetectionResult[]>;
}
```

`detect-onnx` registers itself under the id `detector-onnx`, and
`recognise-faces` picks its detector by name:

```ts
const detectorId = this.settings.detectorId ?? DEFAULT_DETECTOR;
const detector = host.getDevice<ObjectDetector>(detectorId);
```

So a phone-backed detector is a new plugin registering a second device, and a
one-line config change to point at it. Nothing in the face path changes, and
the two can run side by side — which is what makes the comparison below
possible at all.

## The contract, exactly

A replacement detector has to agree with `detect-onnx` on three things, and
getting any of them wrong produces boxes that look plausible and crop the
wrong part of the frame.

**Input.** `{ rgb, width, height, labels }` — raw RGB24, `width * height * 3`
bytes, no header. The face path always calls it with `LOCATE_WIDTH` and
`LOCATE_HEIGHT`, both 640 (`locate.ts:18`), and `labels: ['person']`.

**Letterboxing is the detector's job.** `detect-onnx` letterboxes internally
before inference. The phone must letterbox the same way — fit to square,
centre, pad.

**Output coordinates.** `box` is `0..1` **within the letterboxed 640×640
square**, not within the source frame. The caller undoes it:

```ts
box = unletterbox(found.box, size.width, size.height);
```

(`locate.ts:62`.) A detector that returns boxes already relative to the source
frame will be silently wrong — the numbers stay in range, so nothing errors;
the crops just drift. This is the single most likely way to waste a day.

**Scores** are `0..1`. The floor is `DEFAULT_LOCATE_SCORE = 0.5`, and the
locate pass stops early at `LOCATE_ENOUGH = 0.7`, so a model whose confidence
is calibrated differently changes behaviour even when its boxes are fine.

## Milestone 0 — the experiment, before any of the above

This is the only part that needs doing first, and it needs no phone app at
all. **It shipped in 2.4.0 on 12 December 2026 and is running now**; what is
left is to read the answer.

1. Raise `LOCATE_FRAMES` from 3 to 6 on the Pi, so the locate pass looks at
   every frame the warm reader is already holding. Cost: about 3.8 s per
   event instead of 1.9 s — and only on the events that were already failing,
   because the search still stops at the first frame scoring 0.7. *(Done in
   2.4.0.)*
2. Leave it a few days and read the log for `found no person above 0.5`. The
   same line says how many frames were looked at, so a reading taken before
   the update is told apart from one taken after by whether it says 3 or 6.

If doubling the frames turns misses into hits, the phone has something to
buy and the rest of this document is worth reading again. If the misses stay
misses, the problem is not how many frames get looked at — it is that the
person is not findable in any of them, and an NPU would have made the same
mistake twenty times faster.

**This is cheap, reversible, and answers the question with hardware you
already own.** Do not build an Android app before doing it.

## Milestone 1 — the phone, if Milestone 0 says yes

- An Android foreground service exposing `POST /detect`, taking a JPEG rather
  than raw RGB (640×640 RGB is 1.2 MB; JPEG is ~40 KB and the phone decodes
  it far faster than the network carries the difference).
- TFLite with the NNAPI or GPU delegate. The current model is
  `yolov8n.onnx`; conversion to TFLite is routine but its output must be
  checked against the ONNX one frame by frame, not assumed.
- A `detect-remote` plugin: registers a device, forwards to the phone, falls
  back to `detector-onnx` when the phone is unreachable. A detector that
  disappears when the wifi drops must not take the face path down with it.

The first useful test once that exists is not "is it faster" but "does it
agree": run both detectors over the same held frames and compare boxes. Speed
is worthless if the boxes have moved.

## What would kill this

- **Milestone 0 comes back negative.** Most likely outcome worth planning
  for, and the reason it is Milestone 0.
- **Model conversion changes the boxes.** Recoverable, but it turns a weekend
  into a project.
- **Android kills the service.** Needs a battery-optimisation exemption and
  a permanently plugged-in phone.
- **The battery.** A 2021 cell held at 100 % indefinitely in a warm cupboard
  is the one risk here that is not about software. If this gets built, it
  should run with charge limiting or with the battery out of the equation
  entirely — not merely monitored.

## What this is not

It is not a second NVR, not a camera, and not a way to make Magpie keep up —
it already does. It is one question: whether looking harder finds more
people. Milestone 0 answers that for free.
