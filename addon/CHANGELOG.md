# Changelog

What changed in each version, newest first. Home Assistant shows the entry
for a version in its update dialog, so this is what there is to read before
taking an update.

Entries before 1.2.0 were written back from the commit history rather than
at the time.

## 3.6.0

### Fixed

- **A plate is no longer announced on the strength of one frame.** Found by
  running the reader over a real frame of the drive rather than waiting for
  a car: a parked Toyota reading `151-LH-4060` came back as `151LH406` with
  0.58 confidence on its weakest character. Every character it emitted was
  confident. The model had *dropped* the last one rather than misread it,
  and eight sure characters out of nine look exactly like a good read, so
  the worst-character floor could not catch it. `151LH406` is a plate that
  belongs to nobody, and Magpie would have offered it to you to name.

  Re-cropping the same plate gave `151LH406`, then `151LH400`. That
  disagreement is the signal: a plate that is really there reads the same
  way twice, and a guess does not. Magpie now publishes a plate only once
  two frames of the same event have read it identically, and frames below
  the confidence floor are not counted — two readings agreeing at 12% agree
  about noise.

  The cost is recall on a car that passes in a single legible keyframe. That
  is the right way round: no plate is a gap, a wrong plate is a wrong name
  on somebody's car. Set `plateAgreement: 1` in the plugin's config to
  restore the old behaviour.

- An event that arrives carrying its own bounding box is now read from
  several frames rather than one. Placements were only built for events
  that came without a box, so with the rule above such an event could never
  agree with itself and would never produce a plate at all.

- A debug line on a vehicle event said "no face on that frame", which sends
  you debugging the wrong half of the plugin.

## 3.5.0

- Make the dashboard usable on a phone

## 3.4.0

- Rename a zone without redrawing it

## 3.3.0

- Keep the plates, and let them be named

## 3.2.0

- Read the plate on the car

## 3.1.0

- Let a camera be called what it is

## 3.0.1

- Stop recording stopping itself on an empty disk

## 3.0.0

- Record again, and stop before the disk is full

## 2.14.1

- Speak HTTPS to the NVR, and accept the certificate it signed itself

## 2.14.0

- Ask the NVR ourselves rather than wait to be told

## 2.13.0

- Slice wide frames so distant people survive the detector

## 2.12.0

- Actually send the picture the camera entity promised

## 2.11.0

- Try every frame the person was in, not just the clearest one

## 2.10.0

- Align the face before asking who it is

## 2.9.0

- Let zones decide whether a face is worth looking for

## 2.8.0

- Reach back over every held frame, not a third of them

## 2.7.0

- Take a forgotten name off the events too

## 2.6.0

- Show every face a person is known by, and let one be removed

## 2.5.0

- Stop calling strangers by a householder's name

## 2.4.0

- Stop testing the recorder 2.0 deleted
- Don't run the tests for a docs-only push either
- Don't rebuild the add-on for a docs-only push
- Write down the phone-as-detector idea
- Look at every held frame, not three of six

## 2.3.3

- Release 2.3.3

## 2.3.2

- Say where the picture came from
- A picture even when nobody could be placed

## 2.3.1

- Keep the frame with the person in it

## 2.3.0

- Start keeping records again

## 2.2.2

- Call a stranger a stranger

## 2.2.1

- Say the middle dot, do not spell it

## 2.2.0

- Say who, not just whether

## 2.1.1

- Keep the event preview on screen while the list scrolls

## 2.1.0

- Find the broker every start, and give people one line each

## 2.0.0

- Stop being an NVR

## 1.28.0

- Look through several held frames, and believe none of them if none has a person

## 1.27.0

- Keep the Home Assistant socket awake by asking

## 1.26.0

- Find the person on the frame the face path already holds

## 1.25.0

- Export the camera-detection plugin the way the loader loads it

## 1.24.0

- Build the camera-detection plugin into the add-on image

## 1.23.0

- Take detections from the camera, not from the sub stream

## 1.22.0

- Add a switch for the held-open camera connections

## 1.21.0

- Stay live by dropping frames, and stop naming cars

## 1.20.1

- Restart a warm reader that connects and then says nothing

## 1.20.0

- Hold a frame from the camera, instead of fetching one too late

## 1.19.0

- Release 1.19.0

## 1.18.0

- Keep the frame the crop was cut from, not just the crop
- Release 1.18.0

## 1.17.0

- Keep the picture, stop warning about clips that cannot exist
- Release 1.17.0

## 1.16.0

- Square the head crop against the real frame, not an assumed 16:9
- Release 1.16.0

## 1.15.1

- Let Magpie stop recording when something else already does
- Release 1.15.1

## 1.15.0

- Square the head crop, and say what the frame was cut from
- Send the detector a head, not a whole standing person

## 1.14.0

- Ask the camera for the frame instead of looking for it on disk

## 1.13.1

- Stop the ffmpeg command line publishing the camera password

## 1.13.0

- Read the segment directory once per scan, not once per event

## 1.12.0

- Magpie 1.12.0

## 1.11.0

- Say which collection grew, and why a file could not be read
- Stop the retention sweep freezing the process

## 1.10.0

- Give the heap room while the real bug is found

## 1.9.0

- Let the number of faces kept for naming be set

## 1.8.1

- Keep the most recent faces, not the most recently found

## 1.8.0

- Stop the clip wait from exhausting the heap

## 1.7.0

- Write up moving the NVR onto the same subnet
- Stop the footage share starving the dashboard

## 1.6.0

- Show the face at a size somebody could name

## 1.5.0

- Throw away the recordings that can never be played

## 1.4.0

- Stop running the Raspberry Pi out of memory

## 1.3.0

- Let an event be deleted

## 1.2.1

- Stop finding faces in the blur

## 1.2.0

- Say what changed, where Home Assistant shows it
- Look for faces in the recording, not just the snapshot

## 1.1.0

- Scan snapshots already recorded, instead of waiting

## 1.0.1

- Turning face recognition off should not break the People tab

## 1.0.0

- Version 1.0

## 0.11.0

- Make face recognition a switch, not a file edit

## 0.10.0

- Add the People tab, so naming a face is a click

## 0.9.0

- Recognise faces, locally and only when asked

## 0.8.0

- Show the event preview above the list on a phone

## 0.7.5

- Keep optional dependencies in the build stage

## 0.7.4

- Stop emulating a Raspberry Pi to run tsc

## 0.7.3

- Say "waiting for a picture", not "online"

## 0.7.2

- Show a picture when the live stream cannot run

## 0.7.1

- Stop drawing a box for something that happened half an hour ago

## 0.7.0

- Stop the fake detector outranking the real one

## 0.6.2

- Stop printing the camera password into the add-on log

## 0.6.1

- Find stranded footage that nothing recorded

## 0.6.0

- Offer to remove footage stranded by a move

## 0.5.1

- Stop logging an unconfigured HomeKit bridge as an error

## 0.5.0

- Keep the database off the network share

## 0.4.1

- Fix the live view: parse the MJPEG stream ourselves

## 0.4.0

- Put retention in the add-on options

## 0.3.2

- Stop the dashboard blanking when the poll beats the socket

## 0.3.1

- Make the release push survive a branch that moved
- Let a camera be removed again
- Never offer a version whose image does not exist yet

## 0.3.0

- Add a Check for updates button

## 0.2.3

- Group an NVR's streams by path, not by profile name

## 0.2.2

- One address, no port research — and errors that say what happened

## 0.2.1

- Make network discovery work on a real network

## 0.2.0

- Find cameras by asking them: ONVIF discovery

## 0.1.2

- Quieten two lines the first real start showed

## 0.1.1

- Tell you where the config file actually is

## 0.1.0

- Stop naming the config folder local_magpie
- Give the whole click path to the Repositories dialog
- Point the install instructions at the Apps page, not the Marketplace
- Correct what the add-on docs say about the published images
- Stop naming other projects
- Note the two limits the add-on exposes on the roadmap
- Package Magpie as a Home Assistant add-on
- Make event clips wait for their footage, and fix what that exposed
- Sort out object detection, and fix three bugs it exposed
- Rename the project from Vigil to Magpie
- Add config.local.yaml, a gitignored layer for secrets
- Fix HomeKit pairing storage: use HAPStorage, not node-persist
- Initial commit: Vigil, a local-first NVR with a plugin core
