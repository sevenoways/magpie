# Moving the NVR onto the same subnet

How to stop Magpie's video crossing a router, and why you would bother.

## What this install does today

Home Assistant runs on a Raspberry Pi at **192.168.68.53/24**, with its gateway
and DNS both at 192.168.68.1. It has one live interface — `end0`. The Wi-Fi
interface `wlan0` is not connected, so the Pi is on exactly one network.

The Reolink RLN8-410 answers at **192.168.1.1**, which is not on that network.
It is genuinely the NVR: it speaks ONVIF, and it serves Reolink's own
`Preview_01_main` / `Preview_02_main` RTSP paths. 192.168.68.x is Google Nest
Wifi's default LAN range, so 192.168.1.0/24 is almost certainly the network on
the Nest's upstream side — the ISP router's LAN, with the NVR out there rather
than behind the mesh.

So every frame from both channels leaves the Pi, goes to the Nest at
192.168.68.1, and is routed into a second subnet to reach the NVR. It works.
It has worked all along.

## Why move it

Three reasons, in descending order of how much they should worry you.

**The cameras depend on routing between two subnets.** An ISP router swap, a
Nest factory reset, or putting the Nest into bridge mode renumbers that segment,
and both channels go dark at the same moment. Nothing in Magpie would be wrong;
there would simply be no path. Recording would stop until someone noticed.

**The NVR sits on the segment closest to the internet.** It is in front of the
mesh rather than behind it. That is not an exposure by itself, but it is the
side of the house where a port forward would put it, and internet-facing Reolink
devices are routinely scanned for. Worth checking the ISP router's
port-forwarding page for 554 and 8000 regardless of whether you move anything.

**The NVR holds `.1` of its subnet**, which is conventionally the router's
address. Reolink devices ship as DHCP clients and no sane DHCP server hands out
`.1`, so this is a static address somebody set. It is stable, but it is also the
address an upstream router is most likely to want, and an address conflict
between a router and an NVR is a miserable thing to diagnose.

None of these is urgent. All of them go away if the NVR lives on
192.168.68.0/24 with everything else, where Magpie's traffic is local and has no
router in the path at all.

## What does not change

The eight PoE camera ports on the back of the NVR are a separate network — the
RLN8-410 runs its own DHCP server for them on 172.16.x.x, and its LAN address
has nothing to do with it. Changing how the NVR appears to your house does not
touch how the cameras appear to the NVR. The cameras stay connected, keep their
channel numbers, and keep recording to the NVR's own disk throughout.

The RTSP paths do not change either. Only the host does.

## Doing it

Do the NVR part **on the monitor plugged into the NVR**, not over the network.
The moment you change its address, its web interface disappears from the old
one, and if you have mistyped anything you will have no way back except the
monitor you should have been using.

### 1. Reserve an address on the Nest

Decide the address first — something outside the Nest's dynamic pool, say
`192.168.68.20`.

Nest Wifi has no static-lease screen for a device it has never seen, so this is
easier in the other order: do step 2 first with DHCP, let the NVR appear on the
network, then come back and pin the address it was given.

In the Google Home app: **Wifi → Network settings → Advanced Networking → DHCP
IP reservations → Add IP reservation**, pick the NVR, and set the address.
([Google's instructions](https://support.google.com/googlehome/answer/6274660);
the menu labels shift between app versions, and "Favorites" sometimes stands in
for "Home".)

While you are in there, the Pi is on DHCP too — `Automatic` in **Settings →
System → Network**. Several things point at 192.168.68.53. Worth a reservation
of its own.

### 2. Move the NVR

Physically: plug the NVR's LAN port into the Nest's network rather than the ISP
router.

Then, on the NVR's own monitor, set it to DHCP so the Nest gives it an address
on 192.168.68.0/24. The path depends on firmware:

- **Older UI:** `Menu → Network → General`, set **Network Access** to DHCP, Apply.
- **Newer UI:** `Network → Network Status`, open the **Network access** dropdown,
  choose DHCP, Apply.

([Reolink's article for the older
UI](https://support.reolink.com/hc/en-us/articles/360016081473-How-to-Set-up-Network-General-Settings-on-PoE-NVR),
[and for the
newer](https://support.reolink.com/articles/19263541602201-How-to-Change-Local-Network-Settings-for-Reolink-NVR-New-UI/).)

Note the address it gets. Then go back and do step 1 so it keeps it.

Static on the NVR instead of a reservation also works — same screens, choosing
Static and entering address, netmask 255.255.255.0 and gateway 192.168.68.1. A
reservation is better: the Nest then knows the address is spoken for and will
not hand it to anything else.

### 3. Point Magpie at the new address

Two files, both in `/addon_config/` as the add-on sees them, merged by camera
`id`. The real URLs with credentials are in `config.local.yaml`; `config.yaml`
holds the redacted ones. Change the host in both, leaving the paths alone:

```yaml
cameras:
  - id: rln8-410-ch1
    options:
      main: rtsp://USER:PASSWORD@192.168.68.20:554/Preview_01_main
      sub: rtsp://USER:PASSWORD@192.168.68.20:554/Preview_01_sub
  - id: rln8-410-ch2
    options:
      main: rtsp://USER:PASSWORD@192.168.68.20:554/Preview_02_main
      sub: rtsp://USER:PASSWORD@192.168.68.20:554/Preview_02_sub
```

Magpie reads its config once at start, so restart the add-on: **Settings → Apps
→ Magpie NVR → Restart**.

### 4. Check it took

- The add-on log should show `camera rln8-410-ch1 started (2 stream(s))` and the
  same for ch2, with the stream lines now naming the new address. Credentials
  are redacted there, so the line is safe to read and safe to paste.
- Both cameras should read **online** on Magpie's Live tab with moving pictures.
- A new segment should appear within a minute or two. The System tab's segment
  count going up is the proof that recording, not just viewing, survived.

Leave it half an hour and check the log once more. An RTSP path that is wrong in
some subtle way often works on the first connect and fails on the first
reconnect.

### 5. Afterwards

Remove any port forward on the ISP router that pointed at the NVR's old address.
It now points at nothing, or worse, at whatever next takes 192.168.1.1.

## Backing out

Nothing here is one-way. If anything goes wrong: put the NVR back on the ISP
router's network, set its address back to 192.168.1.1 from the monitor, revert
the two config files, and restart the add-on. Recorded footage lives on the NAS
at `/share/Synology_NAS/magpie` and on the NVR's own disk, and neither is
touched by any of this.

## If you would rather not move it

Reserve 192.168.1.1 for the NVR on whatever serves DHCP for that segment, so
nothing else can ever take it, and check that 554 is not forwarded from the
internet. That leaves the cross-subnet dependency in place but removes the
address conflict and the exposure, which are the two parts that can bite without
warning.
