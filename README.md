# Tellwind Logger (`signalk-tellwind`)

[![CI](https://github.com/pbonrad/signalk-tellwind/actions/workflows/ci.yml/badge.svg)](https://github.com/pbonrad/signalk-tellwind/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/signalk-tellwind)](https://www.npmjs.com/package/signalk-tellwind)
[![License](https://img.shields.io/github/license/pbonrad/signalk-tellwind)](LICENSE)

The boat side of **[Tellwind: follow the boat](https://pbonrad.github.io/tellwind-server/)**, a
live dashboard and logbook for your boat on your own server. This [Signal K](https://signalk.org)
plugin records your boat's position, speed, wind, depth, heel and batteries and uploads them to
your Tellwind server. The server turns them into a live dashboard, automatic tracks, trips, and
share links so family and friends can follow along.

![The Tellwind dashboard: the boat under way, wind instrument, conditions and the track so far](https://raw.githubusercontent.com/pbonrad/tellwind-server/main/docs/screenshots/dashboard-desktop-light.png)

Every few minutes the plugin stores the average, minimum and maximum of each value, so gusts,
the deepest heel and the lowest battery voltage are not lost between records. It works offline
and catches up when a connection is available.

- Runs on a Raspberry Pi or a Victron Cerbo GX (Venus OS Large). No native modules, no runtime
  dependencies.
- Stores records on the device until the server confirms them, then deletes them.
- Survives power cuts, restarts and long periods offline (up to a configurable limit).

## What is recorded

The plugin reads the current value of each path once per second. Every *Interval* minutes it
stores one record that summarises those seconds, under way every minute:

- **Speeds, depths, heel, pitch, battery values:** average, minimum and maximum.
- **Headings, course and wind angles:** the average direction and how steady it was
  (`spread`: 0 = steady, 1 = all over the place, e.g. during a tack). Directions are averaged
  as directions, so 350° and 10° give 0°, not 180°. COG is left out while the boat moves
  slower than 0.3 kn, where it is only GPS noise.
- **Position:** the position at the end of the interval.

Each value also carries `n`, the number of seconds it was available. A second counts only
if the value was updated within the staleness limit; a value with no such second in the
interval is empty (`null`), for example because an instrument was switched off. Values are
raw Signal K SI units; the Tellwind web app converts them for display.

| Value | Signal K path | Unit | Recorded as |
|---|---|---|---|
| Speed over ground (SOG) | `navigation.speedOverGround` | m/s | avg, min, max |
| Speed through water (STW) | `navigation.speedThroughWater` | m/s | avg, min, max |
| Depth below surface | `environment.depth.belowSurface` | m | avg, min, max |
| Depth below transducer | `environment.depth.belowTransducer` | m | avg, min, max |
| Depth below keel | `environment.depth.belowKeel` | m | avg, min, max |
| Heading true | `navigation.headingTrue` | rad | direction, spread |
| Heading magnetic | `navigation.headingMagnetic` | rad | direction, spread |
| Course over ground (COG) | `navigation.courseOverGroundTrue` | rad | direction, spread |
| Position | `navigation.position` | degrees (lat/lon) | at the end of the interval |
| Apparent wind angle (AWA) | `environment.wind.angleApparent` | rad | direction, spread |
| True wind angle (TWA) | `environment.wind.angleTrueWater` | rad | direction, spread |
| True wind direction (TWD) | `environment.wind.directionTrue` | rad | direction, spread |
| Apparent wind speed (AWS) | `environment.wind.speedApparent` | m/s | avg, min, max |
| True wind speed (TWS) | `environment.wind.speedTrue` | m/s | avg, min, max (max = gusts) |
| Heel | `navigation.attitude` → roll | rad | avg, min, max |
| Pitch | `navigation.attitude` → pitch | rad | avg, min, max |
| Battery voltage | `electrical.batteries.<id>.voltage` | V | avg, min, max |
| Battery current | `electrical.batteries.<id>.current` | A | avg, min, max |
| Battery state of charge | `electrical.batteries.<id>.capacity.stateOfCharge` | 0–1 | avg, min, max |

### True wind

Many instruments send only the apparent wind. When Signal K has no true wind, the plugin
calculates it itself, every second, from what the boat sends:

- **True wind angle and speed** (TWA, TWS) from the apparent wind (AWA, AWS) and the speed
  through water. Without a log it uses the speed over ground instead, which gives the wind
  over the ground: close, as long as the current is weak.
- **True wind direction** (TWD) from the true heading, or the magnetic heading plus the
  magnetic variation (most GPS receivers send it). Without a heading it stays empty: the
  course over ground is no stand-in.

It is the same calculation as [signalk-derived-data](https://www.npmjs.com/package/signalk-derived-data)'s,
without corrections for heel, mast motion or leeway. If your instruments or a plugin such as
derived-data already provide true wind, those values are used and nothing is calculated. The
plugin status line says when true wind is calculated and from what.

### Depth

Signal K reports the depth the way your depth instrument is set up: below the transducer
always, and below the surface or below the keel when an offset is set in the instrument. The
plugin records all three as they come, nothing to configure; the Tellwind web app shows one
and names it in a tooltip.

### Vessel details
Once after starting, and whenever they change (checked every 10 minutes), the plugin also
sends what Signal K knows about the vessel from *Server → Settings → Vessel*: MMSI, VHF call
sign, length overall, beam, maximum draft and air height. The Tellwind server shows them as
the boat's details wherever the owner has not entered their own (Tellwind 0.9.0 or newer;
older servers are left alone).

### Routes and course
With Tellwind 0.26.0 or newer (older servers are left alone):
- **Routes:** the routes planned in Tellwind appear in Signal K (for example in Freeboard-SK), and
  Signal K's other routes are sent to Tellwind. Changes and deletions go both ways: **deleting a
  route in Tellwind also deletes it here**. They wait while the boat is offline.
- **Course:** the plugin tells Tellwind which course is active, the next waypoint and how far it is.
- **Starting a course** (off until you switch it on): Tellwind's destination becomes the active course
  when the boat leaves, or when you press *Send to instruments* in Tellwind.

- **Next waypoint:** with *Move on to the next waypoint automatically* (off until you switch it on), a course started by
  Tellwind moves on when the boat is within 0.05 nm of the waypoint (less on short legs), has passed it, or has missed it: it
  gets farther away, the one after it comes closer, and the boat is nearer to the next leg. **It does so in every mode of the
  pilot: in Track mode the boat may turn**, and not every pilot asks first. Without the setting, somebody on board selects the
  next waypoint, for example in Freeboard-SK. An earlier waypoint you select on board stands until the boat has been back
  there. Leave Freeboard-SK's own setting to move on automatically off, or both may do it. Courses started on board are not
  moved on.
- **Newer Signal K servers** (after 2.38) move routes on by themselves (`autoAdvance`), also in Track mode. The plugin then
  leaves it to them, and the setting is locked.
- **Pilot's mode:** while Signal K does not know it (`steering.autopilot.state`), no course is started.
  Without an autopilot, switch on the setting for that.

The plugin **never switches an autopilot on**, never replaces or stops a course set on a chart plotter,
and starts or stops nothing while the pilot is in Track (route) mode. But a pilot you set to Track yourself
follows the active course, so check the route on the chart first. Not for navigation. Before you use Track mode, read
[Tellwind and your autopilot](https://pbonrad.github.io/tellwind-server/autopilot/).

To send the course to a plotter on NMEA 2000, also install `signalk-to-nmea2000` and switch on its
course messages; see
[the server's README](https://github.com/pbonrad/tellwind-server#routes-and-course-on-the-instruments).

### Tracks recorded by Signal K
With Tellwind 0.29.0 or newer and Signal K 2.33 or newer: the plugin **Tracks** (`@signalk/tracks-plugin`) may have
recorded passages from before Tellwind was installed. When you press *Look for tracks* on Tellwind's Imports page, this
plugin sends the boat's own positions for the times Tellwind has no data for, and you choose there which tracks to import.
Nothing is sent without being asked for, and nothing in Signal K changes. There is nothing to switch on.

## Getting started

[What you need](https://pbonrad.github.io/tellwind-server/on-board/), on board and ashore, on one page. Then:

1. **A Tellwind server.** The plugin uploads to a server you run yourself, on a small VPS or a
   home server with Docker. Set it up with the
   [installation guide of tellwind-server](https://github.com/pbonrad/tellwind-server#installation).
2. **An API key for the boat.** In the Tellwind web app, open *Settings* and click
   **Generate API key**. Copy the key; it is shown only once.
3. **This plugin**, from the Signal K Appstore (below), then set the server URL and the key in
   its configuration.

The plugin's status line in Signal K then shows each upload, and the boat appears on the
Tellwind dashboard.

## Installation

You need a Signal K server (v2.x).

**From the Signal K Appstore:** Admin UI → *Appstore* → *Available* → search for *Tellwind* →
*Install*, then restart the server.

**From npm** on the device:

```sh
cd ~/.signalk                 # Venus OS Large: cd /data/conf/signalk
npm install signalk-tellwind
```

**Private install from a tarball** (no npm publishing needed):

```sh
# on your computer, in this repository
npm install && npm pack                 # creates signalk-tellwind-<version>.tgz
scp signalk-tellwind-*.tgz pi@boat.local:/tmp/

# on the device
cd ~/.signalk                           # Venus OS Large: cd /data/conf/signalk
npm install /tmp/signalk-tellwind-*.tgz
```

**For development** (live link to your working copy):

```sh
npm install && npm run build && npm link
cd ~/.signalk && npm link signalk-tellwind
```

Restart Signal K after installing, then open *Server → Plugin Config → Tellwind Logger*.

**Upgrading from 0.1.0:** version 0.2.0 sends averages instead of single readings
(upload format `schemaVersion 2`) and needs a Tellwind server that supports it. Records still
queued by 0.1.0 are not sent; they are moved to `queue/rejected/`.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Server URL | — | Base address of your Tellwind server, e.g. `https://tellwind.example.com`. Must use https. |
| API key | — | The key for this boat from the Tellwind web app (*Settings* → *Generate API key*). Sent with every upload, never written to logs. |
| Interval (minutes) | 5 | Length of one record; values are averaged over this time (about 290 records per day at 5, more under way). |
| One record per minute under way | on | A more exact track and a livelier dashboard: one record per minute while the boat moves faster than 1 kn, and until it has been still for 10 minutes, so a lock or bridge changes nothing. A day with 8 hours under way makes about 670 records instead of 290. Only with an interval of up to 5 minutes. Needs a Tellwind server with "Waiting" (after 0.43.0): an older one reports "arrived" at every short stop. |
| Battery IDs | empty | Battery ids as shown under `electrical.batteries` in the Data Browser (e.g. `house`, `starter`, `0`). Empty = every battery found. |
| Staleness limit (seconds) | 60 | A value not updated within this time stops counting towards the average (e.g. instrument switched off). |
| Upload batch size | 100 | Max records per upload request. Only matters when catching up. Lower it (25–50) for very weak connections. |
| Max stored records | 20000 | Limit for records kept while offline (about 70 days at 5 min, 14 days of sailing without a stop at one per minute; up to about 80 MB on disk). The oldest are deleted first. |
| Compress uploads (gzip) | on | Turn off only if your server does not support it. |
| Share routes with Signal K | on | Routes in Tellwind and Signal K are kept the same, both ways. |
| Let Tellwind start a course on the instruments | **off** | See *Routes and course*. |
| Start courses although the pilot's mode is unknown | **off** | Only for boats without an autopilot, or whose pilot does not report its mode to Signal K. The plugin then can't see Track mode. |
| Move on to the next waypoint automatically | **off** | In every mode of the pilot: in Track mode it may turn the boat, and not every pilot asks first. Try it with someone at the helm. Locked where Signal K does it itself. |

The boat is identified by its Signal K vessel id (*Server → Settings → Vessel*: UUID or MMSI).
Saving the configuration restarts the plugin.

## Status messages

The plugin status line in *Plugin Config* (and on the dashboard) shows what is happening:

| Message | Meaning / what to do |
|---|---|
| `Recorded 10:05 UTC · Uploaded 10:05 UTC · 0 records waiting` | All good. |
| `Running, first record within 30 s` | Just started. A short first record follows about 15 s after the start and is uploaded at once, so after saving the settings you see within seconds whether the server URL and key work (Tellwind shows the boat online). Then records follow at every whole interval (e.g. 10:05), under way every minute. |
| `Upload failing: network error (ENOTFOUND) …; retry 10:12 UTC · 12 records waiting` | No connection or server down. Records are kept and sent automatically later. Nothing to do. |
| `Upload failing: HTTP 404 — check the server URL` | The URL is wrong. |
| `Server rejected API key (401) — update the key in plugin config` (error) | Uploads are paused. Enter the correct key and save; queued records are sent right away. |
| `Waiting for valid clock` | The device clock is not set yet (e.g. after a cold boot without internet). Records start once system time or GPS time is available. |
| `Warning: system clock differs from GPS by N min` | Record times come from the system clock. Fix time sync (NTP, or a GPS time plugin). |
| `N oldest records dropped (storage limit)` | Offline long enough to hit *Max stored records*. |
| `N records refused by server (see queue/rejected)` | The server permanently refused some records (bad data or incompatible version). They are kept in the `rejected` folder for inspection. |
| `Cannot store record: ENOSPC` (error) | The device storage is full. |

## How it works

1. The plugin subscribes to the paths above and keeps the latest value of each. Once per
   second it adds every fresh value to the running average, minimum and maximum.
2. About 15 s after it starts it writes a short first record (so a new setup shows at once
   whether the connection works), then one at every whole interval (10:00, 10:05, …) and
   under way at every whole minute, each covering the time since the one before. Records go to its local queue in
   `~/.signalk/plugin-config-data/signalk-tellwind/queue/` (one small JSON file per record,
   written atomically so a power cut cannot corrupt it).
3. It uploads queued records in batches to `POST {Server URL}/api/v1/ingest` and deletes them
   only after the server answers with success.
4. If the upload fails it retries with increasing delays (30 s up to 30 min; up to 5 min when
   simply offline). Re-sending is safe: the server stores each boat + timestamp only once.

The upload contract is specified in [`openapi/ingest.yaml`](openapi/ingest.yaml).

## Privacy and security

- Only the values listed above, the vessel id, timestamps, the vessel details (MMSI, call
  sign, dimensions; see *Vessel details*), Signal K's routes and the active course are sent, and, only when you look for tracks in Tellwind,
  the boat's own positions recorded by Signal K. The Tellwind server never shows MMSI or
  call sign on public share pages.
- Use an `https://` server URL; with `http://` the key travels unencrypted (the plugin warns).
- The API key is never logged. Note that Signal K stores plugin settings, including the key,
  unencrypted in `plugin-config-data/signalk-tellwind.json` on the device.

## Troubleshooting

- **Values are empty** — check the path in *Data Browser*. True wind needs at least the
  apparent wind and a boat speed (see above); depth below surface or keel needs an offset set in
  the depth instrument. Batteries: check the ids in *Battery IDs*.
- **Debug log** — *Server → Server Log*, enable debug for `signalk-tellwind`.
- **Records not uploading** — the status line shows the last error and the next retry time.

## Development

```sh
npm install
npm run build        # TypeScript → dist/
npm test             # unit + end-to-end tests (vitest, Node >= 22)
npm run typecheck
npm run check:contract   # upload contract still matches the Tellwind server's copy
```

### Mock ingest server

A local stand-in for the Tellwind server (needs Node ≥ 22.18):

```sh
npm run mock-server -- --port 3999 --key test-key
curl -X POST 'http://127.0.0.1:3999/__mode?mode=500'   # ok 401 403 413 422 429 500 503 flaky drop
curl http://127.0.0.1:3999/__records                   # what has been stored
```

`drop` stores the batch but cuts the connection before replying, to test duplicate-free resends.

### Testing with Signal K sample data

```sh
# 1. a throwaway Signal K install and config dir
mkdir -p /tmp/sk && cd /tmp/sk && npm init -y && npm install signalk-server
mkdir -p /tmp/skconf/plugin-config-data && cd /tmp/skconf && npm init -y

# 2. install this plugin from a tarball
cd <this repo> && npm pack --pack-destination /tmp
cd /tmp/skconf && npm install /tmp/signalk-tellwind-*.tgz
cat > plugin-config-data/signalk-tellwind.json <<'EOF'
{ "enabled": true, "configuration": { "serverUrl": "http://127.0.0.1:3999",
  "apiKey": "test-key", "intervalMinutes": 1 } }
EOF

# 3. run the mock server and Signal K with recorded NMEA 2000 data
cd <this repo> && npm run mock-server -- --port 3999 --key test-key &
PORT=3300 /tmp/sk/node_modules/.bin/signalk-server -c /tmp/skconf --sample-n2k-data

# 4. after a minute or two
curl http://127.0.0.1:3999/__records
```

Admin UI: http://localhost:3300. Switch the mock to `401` or `500` to see the status messages.

With `--sample-n2k-data` (Signal K 2.37.0) you can expect SOG, STW, depth below transducer,
heading true, COG, position, AWA, AWS and one battery (`1`: voltage and current) to be filled,
and true wind (TWA, TWS, TWD) calculated by the plugin. Heading magnetic, depth below surface
or keel, heel/pitch and battery state of charge are empty because the sample contains no such
data.

## Contributing

Contributions are welcome: bug reports, ideas and pull requests. Problems with the dashboard,
tracks or sharing belong to the [server's issues](https://github.com/pbonrad/tellwind-server/issues);
security problems are reported privately ([SECURITY.md](SECURITY.md)). Please run `npm test` and
`npm run typecheck` before opening a pull request, and keep the constraints in `CLAUDE.md` in
mind (no runtime dependencies or native modules, never log the API key). By submitting a
contribution you agree that it is licensed under the Apache License 2.0 (section 5 of the
license).

## License

Copyright 2026 Peter Bonrad. Licensed under the [Apache License, Version 2.0](LICENSE).
