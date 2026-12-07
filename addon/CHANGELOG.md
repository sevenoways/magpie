# Changelog

What changed in each version, newest first. Home Assistant shows the entry
for a version in its update dialog, so this is what there is to read before
taking an update.

Entries before 1.2.0 were written back from the commit history rather than
at the time.

## 1.9.0

- Let the number of faces kept for naming be set

  `maxUnknown` in the plugin's settings, default 40 as before, ceiling 2000.
  Worth raising before scanning stored footage, which can turn up far more
  strangers at once than a day of live detection does. It is a disk budget as
  much as a list length — two pictures are kept per face — so it is still
  bounded, and a value that makes no sense falls back to the default with a
  line in the log rather than stopping face recognition from loading.

## 1.8.1

- Keep the most recent faces, not the most recently found

  The list of faces waiting to be named holds forty. It was ordered by when
  each face was found, which is the same as when the person was there, right
  up until something scans old footage — that walks backwards through the
  archive, so each older face went to the front and the newest were the ones
  thrown away. Scanning a week would have left the forty oldest faces and
  deleted yesterday's. A face is now filed under when the person was there,
  which is also the time the dashboard shows beside it.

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
