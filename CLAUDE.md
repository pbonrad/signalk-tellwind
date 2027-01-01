# signalk-tellwind — Tellwind Logger

Boat-side Signal K server plugin for **Tellwind: follow the boat**. It samples selected
self-vessel values once per second and every N minutes stores one record of interval
summaries (avg/min/max, circular mean for angles), queues it on local disk, and uploads
queued records over HTTPS when the server is reachable, deleting them after a 2xx.

## Stack
- TypeScript → CommonJS in `dist/` (`tsc`). Node ≥ 18 (uses global `fetch`, `zlib`).
- **Zero runtime dependencies.** `@signalk/server-api` is dev-only and imported with
  `import type` only. No native modules (must run on Raspberry Pi 5 and Victron Cerbo GX
  / Venus OS Large).
- Tests: vitest. Fake `ServerAPI` in `test/helpers/fakeApp.ts`.
- Entry: `src/index.ts` (`export =` the factory) → `src/plugin.ts` (`createPlugin`).

## Commands
```sh
npm install
npm run build        # tsc → dist/
npm run typecheck    # src + tests
npm test             # vitest run (Node >= 22)
npm run check:contract [-- --remote|--local]   # openapi/ingest.yaml == server's contract/ingest.yaml
node scripts/smoke-node18.cjs                  # built dist/ on any Node: start, upload, stop
npm run mock-server -- --port 3999 --key test-key [--mode ok]   # Node >= 22.18
curl -X POST 'http://127.0.0.1:3999/__mode?mode=500'  # ok|401|403|413|422|429|500|503|flaky|drop
curl http://127.0.0.1:3999/__records
```
Mock server: `test/mock/mockIngestServer.ts` (self-contained, erasable TS only, so Node can
run it without a build). `drop` mode stores the batch but kills the connection before the
reply — use it to test idempotent resends.

## Module layout (target)
| File | Role |
|---|---|
| `src/config.ts` | JSON Schema, defaults, `parseConfig` (never throws) |
| `src/paths.ts` | path table, battery path parsing, value extractors |
| `src/aggregate.ts` | `LinearAccumulator`, `CircularAccumulator`, `round4` (4 decimals) |
| `src/sampler.ts` | `Sampler` interface + `AggregatingSampler`: latest-value cache, `sample()` once per second, `takeRecord()` / `reset()` |
| `src/clock.ts` | `ClockGate` (floor date / GPS time), `loadBuildFloor` |
| `src/subscription.ts` | `subscribe()` on vessels.self, `handleDelta()` routing |
| `src/queue.ts` | `FileQueue`: one JSON file per record, atomic tmp+rename, cap |
| `src/uploader.ts` | payload, gzip, response classification, backoff, 401 latch |
| `src/vessel.ts` | `readVessel` (MMSI, `communication.callsignVhf`, `design.length.overall` / `beam` / `draft.maximum` / `airHeight`, plain or `{value}` nodes) and `VesselReporter`: `PUT /api/v1/vessel` 10 s after start and when changed (checked every 10 min); 404 (older server) / 401 / 403 end it until restart, other failures retry at the next check (contract 2.2) |
| `src/sync.ts` | `Sync`: long-polls `GET /api/v1/boat/plan` (contract 2.3), hands routes to `RouteShare` and commands to `Course`, sends the outbox (route changes made offline); 404 without `not_found` (older server) / 401 / 403 end it until restart |
| `src/tracks.ts` | `TrackSender`: answers the plan's `tracks` request (contract 2.4) with the own vessel's positions from Signal K's Track API (`app.getTrackApi`, 2.33+), only inside the gaps asked for, in windows of 30 days and parts of 5000; runs beside the long poll (`Sync`, or `TracksOnly` in sync.ts while *Share routes with Signal K* is off: no setting for tracks, owner's decision), retries from the last part that arrived, says why there is nothing (`unsupported`, `no_provider`, `failed`). Read only |
| `src/client.ts`, `src/store.ts` | `BoatClient` (HTTP for sync), `Store` (`routes.json`: the plan with its lines, id aliases, outbox; so routes and the start on leaving work offline) |
| `src/routes.ts` | `RouteShare`: Signal K `routes` resource provider for Tellwind's routes, other providers' routes → Tellwind; the route being followed is frozen until the course ends |
| `src/course.ts` | `Course`: report, start, stop, start on leaving, arrival. Every refusal lives here |
| `src/advance.ts` | `Advance`: when a course moves on (reached, passed, missed; 3 fixes in a row must agree; a waypoint selected on board stands until the boat has been there) and the arrival circle given to Signal K. Signal K ≤ 2.38 only raises an alert at a waypoint; newer servers with `autoAdvance` are left to do it |
| `src/geo.ts` | `joinRoute`: the first waypoint to steer for |
| `src/scheduler.ts` | interval: sample → enqueue → kick uploader; a short first record 15 s after each start (`firstRecordMs`, owner's wish: saving the settings shows at once whether URL and key work; skipped when the boundary is < 30 s away), stamped with the whole second; every record's `intervalSeconds` = time since the start / the record before (≤ the interval) |
| `src/underway.ts` | `UnderWay` (owner, 2027-01-01): one record per minute under way (average SOG of a minute above 1 kn, without SOG > 30 m moved), one per interval once still for 10 minutes. Only how often, never what a track is: the server decides that. The scheduler wakes every whole minute and goes on adding to the same record while still, so leaving makes one shorter record. Only with an interval ≤ 5 min (`MINUTE_UP_TO`): the server would report others offline after each stop |
| `src/status.ts` | `formatStatus()`: one status line or error, never contains the key |
| `src/plugin.ts` | lifecycle, wiring, status refresh (deduplicated) |
| `openapi/ingest.yaml` | upload contract (source of truth for the server) |

The sampler is isolated on purpose: a future avg/min/max sampler replaces it without
touching queue, uploader, or the contract envelope (bump `schemaVersion`).

## Recorded paths (raw SI units)
| Record key | Signal K source | Unit |
|---|---|---|
| navigation.speedOverGround | same | m/s |
| navigation.speedThroughWater | same | m/s |
| environment.depth.belowSurface | same (instrument offset > 0, or derived-data) | m |
| environment.depth.belowTransducer | same (raw backup) | m |
| environment.depth.belowKeel | same (instrument offset < 0, or derived-data) | m |
| navigation.headingTrue | same | rad |
| navigation.headingMagnetic | same | rad |
| navigation.courseOverGroundTrue | same | rad |
| navigation.position | same, `{latitude, longitude}` | deg |
| environment.wind.angleApparent (AWA) | same | rad |
| environment.wind.angleTrueWater (TWA) | same, else calculated (`src/trueWind.ts`) | rad |
| environment.wind.directionTrue (TWD) | same, else heading (true, or magnetic + `navigation.magneticVariation`) + TWA | rad |
| environment.wind.speedApparent (AWS) | same | m/s |
| environment.wind.speedTrue (TWS) | same — *not* `speedTrueWater`, which isn't in the spec | m/s |
| navigation.attitude.roll (heel) | `navigation.attitude` object `.roll` | rad |
| navigation.attitude.pitch | `navigation.attitude` object `.pitch` | rad |
| electrical.batteries.{id}.voltage | same | V |
| electrical.batteries.{id}.current | same | A |
| electrical.batteries.{id}.capacity.stateOfCharge | same | ratio 0–1 |

Battery ids come from the `batteryIds` setting; an empty list means all batteries found.

**True wind fallback** (0.3.0, owner's decision: no extra plugin needed, no boat data to enter): `sampleTrueWind`
in sampler.ts, each second after the normal sampling. TWA, TWS and TWD are each filled only while their own path
has no fresh value (instruments / derived-data win, never mixed within a path). TWA/TWS = AWA/AWS minus boat speed
(STW, else SOG), the same vector method as derived-data; TWD = true heading (else magnetic + variation) + TWA, never
from COG. No heel/upwash/leeway corrections. `lastCalculated` → status line "True wind calculated (…)".
Depth: Signal K's NMEA converters already turn the instrument's offset into belowSurface (> 0) or belowKeel (< 0),
so the plugin only records all three; no transducer setting (owner's decision).

## Upload contract (see `openapi/ingest.yaml`)
The server lives in a separate repo, `../tellwind-server`, which keeps a copy in
`contract/ingest.yaml`. Any contract change must be made in both (and is a server change too).

`POST {serverUrl}/api/v1/ingest`, `Authorization: Bearer <apiKey>`, optional
`Content-Encoding: gzip`. Body `{ schemaVersion: 2, boatId, sentAt, records: [{ ts,
intervalSeconds, samples, values }] }`. v1 (instant snapshots, plugin 0.1.0) is withdrawn;
servers answer it with 422.
- v2 values per path: linear `{avg, min, max, n}`, angles `{mean, spread, n}` (circular mean,
  spread = 1 − R; COG seconds skipped while SOG < 0.15 m/s), position = latest fresh fix at
  the boundary, `null` = no valid second. Sampled once per second; `ts` = interval end.
- `test/contract.test.ts` validates against the YAML with Ajv (as the server does) and checks
  that the mock's own record checks (`checkRecordV2`) agree. Dev deps ajv, ajv-formats, yaml
  are test-only.
- `boatId` = `app.selfId` as is (UUID or MMSI URN).
- Idempotent on (boatId, ts); 200 `{accepted, duplicates}`.
- 401/403 → stop uploading, `setPluginError`, wait for config change. 413 → halve batch.
  400/422 → 3 attempts on the same batch, then move to `queue/rejected/`. 429/5xx/other →
  exp. backoff with equal jitter (30 s → 30 min cap), honour `Retry-After` (max 1 h).
  Network errors/timeouts (boat offline) cap at 5 min. 404 adds a "check the server URL" hint.
- Uploader: `kick()` is cheap and respects the backoff window; `stop()` aborts in-flight
  requests. Per-request timeout 60 s. URLs in logs go through `redactUrl()`.
- Node 18 floor: no `AbortSignal.any` (combine signals by hand).
- The backoff timer clears `nextAttemptAt` before `kick()`: timers can fire ~1 ms early and
  the retry would otherwise be swallowed (regression test exists).
- Scheduler: `setInterval` 1 s → `sampler.sample(monoNow)`; chained `setTimeout` for the
  interval, aligned to wall-clock boundaries; record `ts` = nearest boundary = end of the
  interval (e.g. 10:05:00.000Z). While the clock gate is closed the interval is discarded
  (`reset()`). Kicks the uploader at start for old backlog.
- `start()` is sync; queue init is async, guarded by a per-run `stopped` flag so a quick
  `stop()` leaves nothing running. `stop()` returns a Promise and awaits everything.
- `createPlugin(app, hooks)` — `hooks` (interval, sampleMs, alignment, backoff, clock floor) are for
  tests only; Signal K passes just `app`.
- Status priority: 401/403 → `setPluginError`; queue write failure → `setPluginError`;
  otherwise one `setPluginStatus` line (recorded · upload · waiting · warnings, incl. GPS clock
  skew > 5 min).

## Testing against a real Signal K server
Full steps in README → "Testing with Signal K sample data" (throwaway server install, tarball
install of the plugin, `intervalMinutes: 1`, mock server on 3999, `--sample-n2k-data`).
Verified with signalk-server 2.37.0: queue lives in `<configDir>/plugin-config-data/signalk-tellwind/queue/`;
sample data fills SOG, STW, belowTransducer, headingTrue, COG, position, AWA, AWS, battery `1`
(voltage, current). Its `navigation.datetime` is from 2014 and is correctly ignored by the
clock gate. v2 checked 2026-12-02 (0.2.0, 1-min interval): first record partial (samples 55),
then 60; battery `1` appears ~35 s after start (n 20 in the first record); belowTransducer
in the sample swings 32–71 m. `sample()` costs ~2 µs (Mac); record ≈ 2 KB, ≈ 0.4 KB gzipped.
Plugin status is readable at `GET /skServer/plugins` (`statusMessage`); saving
config via `POST /skServer/plugins/signalk-tellwind/config` restarts the plugin.

## Packaging
- License: Apache-2.0 (`LICENSE` is the verbatim apache.org text; copyright line lives in
  `NOTICE`). Both are in the `files` whitelist.
- Build runs on `prepack` (not `prepare`): consumers install the prebuilt `dist/` and need no
  install scripts. `files`: dist/, openapi/, docs/ (only the Appstore icon), README.md.
- Appstore metadata in `package.json` → `signalk`: `displayName`, `appIcon` (must be inside the
  package), `screenshots` (absolute URLs to tellwind-server's `docs/screenshots/*.png` on main, so
  the package stays small and the pictures current; renaming them there breaks these links),
  no `recommends` (true wind is calculated by the plugin since 0.3.0). The Appstore shows npm's
  `description`, so it must say what Tellwind is.
- `.github/workflows/signalk-ci.yml` calls Signal K's shared plugin CI (Linux x64/arm64, macOS,
  Windows, Node 22–26, real Signal K install): the Appstore's test indicator.
- Install: App Store / `npm install signalk-tellwind` / tarball (`npm pack`) / `npm link`, in
  `~/.signalk` (Venus OS Large: `/data/conf/signalk`).

## CI and dependencies
`.github/workflows/ci.yml`: typecheck, contract check (against tellwind-server main), tests and
build on Node 22 and 24; then `scripts/smoke-node18.cjs` runs the built plugin on Node 18
(the supported floor; vitest itself needs Node >= 22).
`.github/dependabot.yml`: weekly npm and Actions updates, grouped, 14-day cooldown, no
@types/node majors. Same setup style as tellwind-server.
GitHub rulesets on main: "no force push or deletion" (never rewrite pushed history) and
"CI must pass" (admins bypass, so direct pushes work).

## Hard constraints
- Never crash on missing/odd data: a value counts for a second only if fresh (updated within
  `stalenessSeconds`, by local receive time); no counted second in the interval → `null`.
- Clock gate: no records until system time ≥ build-time floor date **or**
  `navigation.datetime` has been received. Status shows "Waiting for valid clock".
- Delete queued records only after a 2xx. Enforce `maxQueuedRecords` by dropping oldest.
- Queue file = `<ts with ':'→'-'>.json` (lexical order = time order); write is tmp + fsync +
  rename. Corrupt files, files without the v2 record shape (v1 left by 0.1.0) and
  server-rejected batches go to `queue/rejected/` (max 1000).
  Same ts overwrites (matches the server's boatId+ts uniqueness).
- Queue lives under `app.getDataDirPath()`, never in the package directory.
- **Never log or put the API key in status messages or errors.**
- **Course:** never engage a pilot; never replace or stop a plotter's course; start and stop nothing while the pilot is in
  Track mode; an unknown pilot mode counts as
  "may be in Track mode" (no start) unless `ignoreUnknownPilot`; `gps` counts as Track mode (older pypilots); only with `courseControl` (off by default). A route is deleted in Tellwind only on an explicit delete delta (`null`).
- **Moving on to the next waypoint** (owner's decision 2026-12-24, replaces the hold in Track mode): one setting, `advanceWaypoints`, off
  by default; on, it moves on in every pilot mode, also an unknown one. Where Signal K does it itself (`autoAdvance`, after 2.38, on by
  default) the plugin leaves it alone and the setting is locked (`schemaServerMovesOn`). `advanceInTrackMode` of 0.5 and 0.6.0 is read as it.
- Signal K's resource and course APIs are feature-detected: older servers keep logging.
- `start()` subscribes and starts timers; `stop()` must unsubscribe, clear all timers,
  and abort in-flight requests.
- Subscribe with `policy: 'instant'` (minPeriod 1000). Never `fixed`: it re-sends the last
  value every period, which would make stale values look fresh. A delta with
  `state.timedOut` clears the cached value immediately.
- Staleness uses a monotonic clock (`performance.now()`), never wall time.
- The floor date is written to `dist/build-info.json` by `scripts/write-build-info.mjs`
  during `npm run build`; `FALLBACK_FLOOR` in `src/clock.ts` is used when it is missing.
- Use `app.subscriptionmanager.subscribe` (not `streambundle`), `setPluginStatus`/
  `setPluginError` (not the deprecated `setProvider*`).
- Pin dev dependencies to exact versions at least two weeks old.

## Settings
serverUrl, apiKey, intervalMinutes (5), minuteUnderWay (true, also after an update: owner), batteryIds ([]), stalenessSeconds (60),
batchSize (100), maxQueuedRecords (20000), gzip (true), shareRoutes (true), courseControl (false), advanceWaypoints (false), ignoreUnknownPilot (false).

## Process
Phased: 0 scaffold → 1 sampler → 2 queue → 3 uploader + mock server → 4 wiring/lifecycle →
5 real-server check + README. Run tests and commit after each phase.

v2 (aggregates, plugin 0.2.0), agreed 2026-12-02: 1 contract v2 + mock → 2 `AggregatingSampler`
(pure, unit tests) → 3 wiring (1 s tick, v1 queue files → `rejected/`, v1 code removed) →
4 real Signal K check, docs, 0.2.0. Publish only after the server accepts v2.
