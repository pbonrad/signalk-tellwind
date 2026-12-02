# Tellwind Logger (`signalk-tellwind`)

Boat-side logger for **Tellwind: follow the boat**. A [Signal K](https://signalk.org) server
plugin that records a snapshot of navigation, wind, depth, attitude and battery data every few
minutes and uploads it to your Tellwind server. It works offline and catches up when a
connection is available.

- Runs on a Raspberry Pi or a Victron Cerbo GX (Venus OS Large). No native modules, no runtime
  dependencies.
- Stores snapshots on the device until the server confirms them, then deletes them.
- Survives power cuts, restarts and long periods offline (up to a configurable limit).

## What is recorded

One record every *Interval* minutes. Values are raw Signal K SI units; the Tellwind web app
converts them for display. A value is empty (`null`) when it was not received within the
staleness limit, for example because an instrument is switched off.

| Value | Signal K path | Unit |
|---|---|---|
| Speed over ground (SOG) | `navigation.speedOverGround` | m/s |
| Speed through water (STW) | `navigation.speedThroughWater` | m/s |
| Depth below surface | `environment.depth.belowSurface` | m |
| Depth below transducer | `environment.depth.belowTransducer` | m |
| Heading true | `navigation.headingTrue` | rad |
| Heading magnetic | `navigation.headingMagnetic` | rad |
| Course over ground (COG) | `navigation.courseOverGroundTrue` | rad |
| Position | `navigation.position` | degrees (lat/lon) |
| Apparent wind angle (AWA) | `environment.wind.angleApparent` | rad |
| True wind angle (TWA) | `environment.wind.angleTrueWater` | rad |
| True wind direction (TWD) | `environment.wind.directionTrue` | rad |
| Apparent wind speed (AWS) | `environment.wind.speedApparent` | m/s |
| True wind speed (TWS) | `environment.wind.speedTrue` | m/s |
| Heel | `navigation.attitude` → roll | rad |
| Pitch | `navigation.attitude` → pitch | rad |
| Battery voltage | `electrical.batteries.<id>.voltage` | V |
| Battery current | `electrical.batteries.<id>.current` | A |
| Battery state of charge | `electrical.batteries.<id>.capacity.stateOfCharge` | 0–1 |

### Calculated values

True wind (TWA, TWS, TWD) and depth below surface are usually **not** sent by instruments
directly. Install a plugin that calculates them, such as
[signalk-derived-data](https://www.npmjs.com/package/signalk-derived-data), and enable:

- true wind from apparent wind and speed through water (TWA/TWS), and wind direction (TWD)
- depth below surface (set *Server → Settings → Vessel → depth of transducer* first)

Without it these values stay empty; everything else still works. *Depth below transducer* is
recorded as a raw backup.

## Installation

You need a Signal K server (v2.x) and the URL and API key of your Tellwind server.

**From the Signal K App Store** (once published): Admin UI → *Appstore* → *Available* → search
for *Tellwind* → *Install*, then restart the server.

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

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Server URL | — | Base address of your Tellwind server, e.g. `https://tellwind.example.com`. Must use https. |
| API key | — | The key issued by your Tellwind server for this boat. Sent with every upload, never written to logs. |
| Interval (minutes) | 5 | How often a snapshot is taken (about 290 records per day at 5). |
| Battery IDs | empty | Battery ids as shown under `electrical.batteries` in the Data Browser (e.g. `house`, `starter`, `0`). Empty = every battery found. |
| Staleness limit (seconds) | 60 | A value not updated within this time is recorded as empty. |
| Upload batch size | 100 | Max records per upload request. Only matters when catching up. Lower it (25–50) for very weak connections. |
| Max stored records | 20000 | Limit for records kept while offline (about 70 days at 5 min, roughly 20 MB). The oldest are deleted first. |
| Compress uploads (gzip) | on | Turn off only if your server does not support it. |

The boat is identified by its Signal K vessel id (*Server → Settings → Vessel*: UUID or MMSI).
Saving the configuration restarts the plugin.

## Status messages

The plugin status line in *Plugin Config* (and on the dashboard) shows what is happening:

| Message | Meaning / what to do |
|---|---|
| `Snapshot 10:05 UTC · Uploaded 10:05 UTC · 0 records waiting` | All good. |
| `Running, first snapshot pending` | Just started; the first snapshot is taken at the next whole interval (e.g. 10:05). |
| `Upload failing: network error (ENOTFOUND) …; retry 10:12 UTC · 12 records waiting` | No connection or server down. Records are kept and sent automatically later. Nothing to do. |
| `Upload failing: HTTP 404 — check the server URL` | The URL is wrong. |
| `Server rejected API key (401) — update the key in plugin config` (error) | Uploads are paused. Enter the correct key and save; queued records are sent right away. |
| `Waiting for valid clock` | The device clock is not set yet (e.g. after a cold boot without internet). Snapshots start once system time or GPS time is available. |
| `Warning: system clock differs from GPS by N min` | Record times come from the system clock. Fix time sync (NTP, or a GPS time plugin). |
| `N oldest records dropped (storage limit)` | Offline long enough to hit *Max stored records*. |
| `N records refused by server (see queue/rejected)` | The server permanently refused some records (bad data or incompatible version). They are kept in the `rejected` folder for inspection. |
| `Cannot store snapshot: ENOSPC` (error) | The device storage is full. |

## How it works

1. The plugin subscribes to the paths above and keeps the latest value of each.
2. At every whole interval (10:00, 10:05, …) it writes one record to its local queue in
   `~/.signalk/plugin-config-data/signalk-tellwind/queue/` (one small JSON file per record,
   written atomically so a power cut cannot corrupt it).
3. It uploads queued records in batches to `POST {Server URL}/api/v1/ingest` and deletes them
   only after the server answers with success.
4. If the upload fails it retries with increasing delays (30 s up to 30 min; up to 5 min when
   simply offline). Re-sending is safe: the server stores each boat + timestamp only once.

The upload contract is specified in [`openapi/ingest.yaml`](openapi/ingest.yaml).

## Privacy and security

- Only the values listed above, the vessel id and timestamps are sent.
- Use an `https://` server URL; with `http://` the key travels unencrypted (the plugin warns).
- The API key is never logged. Note that Signal K stores plugin settings, including the key,
  unencrypted in `plugin-config-data/signalk-tellwind.json` on the device.

## Troubleshooting

- **Values are empty** — check the path in *Data Browser*. True wind and depth below surface
  need a calculating plugin (see above). Batteries: check the ids in *Battery IDs*.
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
heading true, COG, position, AWA, AWS and one battery (`1`: voltage and current) to be filled.
Heading magnetic, true wind, depth below surface, heel/pitch and battery state of charge are
empty because the sample contains no such data and no calculating plugin is installed.

## Contributing

Contributions are welcome: bug reports, ideas and pull requests. Please run `npm test` and
`npm run typecheck` before opening a pull request, and keep the constraints in `CLAUDE.md` in
mind (no runtime dependencies or native modules, never log the API key). By submitting a
contribution you agree that it is licensed under the Apache License 2.0 (section 5 of the
license).

## License

Copyright 2026 Peter Bonrad. Licensed under the [Apache License, Version 2.0](LICENSE).
