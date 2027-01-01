import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Plugin, ServerAPI, Unsubscribes } from '@signalk/server-api'
import { BoatClient } from './client'
import { ClockGate, loadBuildFloor } from './clock'
import { MINUTE_UP_TO, parseConfig, PLUGIN_DESCRIPTION, schema, schemaServerMovesOn, uiSchema, uiSchemaServerMovesOn, type PluginConfig } from './config'
import { Course, COURSE_NUMBERS, COURSE_STATES } from './course'
import { FileQueue } from './queue'
import { RouteShare } from './routes'
import { AggregatingSampler, type Calculated } from './sampler'
import { Scheduler, type TickResult } from './scheduler'
import { formatStatus } from './status'
import { Store } from './store'
import { subscribe, subscribePaths } from './subscription'
import { Sync, TracksOnly } from './sync'
import { TrackSender } from './tracks'
import { UnderWay } from './underway'
import { Uploader } from './uploader'
import { readVessel, VesselReporter } from './vessel'

export const PLUGIN_ID = 'signalk-tellwind'
export const PLUGIN_NAME = 'Tellwind Logger'

/** Internal overrides for tests; Signal K never passes these. */
export interface PluginTestHooks {
  intervalMs?: number
  sampleMs?: number
  align?: boolean
  baseBackoffMs?: number
  clockFloor?: Date
  /** First vessel-details check after the start (default 10 s). */
  vesselFirstMs?: number
  /** How often the course is looked at (default 1 s). */
  courseMs?: number
  /** How long the server may hold a request for the plan (default 50 s). */
  waitSeconds?: number
}

function packageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function errMessage(err: unknown): string {
  const e = err as NodeJS.ErrnoException
  return e?.code ? `${e.code}` : String((err as Error)?.message ?? err)
}

/** Everything belonging to one start()…stop() cycle. */
interface Run {
  stopped: boolean
  unsubscribes: Unsubscribes
  scheduler?: Scheduler
  uploader?: Uploader
  vessel?: VesselReporter
  /** Routes and course; ends what it started. */
  boat?: { stop: () => Promise<void> }
  ready: Promise<void>
}

/**
 * Signal K plugin factory. Signal K calls this with the server API and expects
 * a Plugin object back.
 */
export function createPlugin(app: ServerAPI, hooks: PluginTestHooks = {}): Plugin {
  let run: Run | null = null
  /** Signal K moves routes on itself: the setting for it is locked (Signal K asks for the schema each time it shows the settings). */
  let serverMovesOn = false

  /**
   * The connection the server can ask through. `share`: routes and the course (contract 2.3); searches for tracks (2.4)
   * always, as nothing is sent without somebody pressing the button in Tellwind (owner's decision: no setting).
   */
  const startBoatSync = async (current: Run, config: PluginConfig, boatId: string, share: boolean): Promise<Run['boat']> => {
    const monoNow = () => performance.now()
    const log = (m: string) => app.debug(m)
    const client = new BoatClient({ serverUrl: config.serverUrl, apiKey: config.apiKey, boatId, userAgent: `${PLUGIN_ID}/${packageVersion()}` })
    const tracks = new TrackSender({ app, client, log, ...(hooks.baseBackoffMs !== undefined ? { baseBackoffMs: hooks.baseBackoffMs } : {}) })
    const timing = {
      ...(hooks.waitSeconds !== undefined ? { waitSeconds: hooks.waitSeconds } : {}),
      ...(hooks.baseBackoffMs !== undefined ? { baseBackoffMs: hooks.baseBackoffMs } : {}),
    }
    if (!share) {
      const only = new TracksOnly({ client, tracks, log, ...timing })
      only.start()
      return { stop: () => only.stop() }
    }
    const store = new Store(path.join(app.getDataDirPath(), 'routes.json'), log)
    await store.load()
    if (current.stopped) return undefined
    const course = new Course({
      app,
      store,
      control: config.courseControl,
      advanceWaypoints: config.advanceWaypoints,
      ignoreUnknownPilot: config.ignoreUnknownPilot,
      now: monoNow,
      send: async (report) => {
        try {
          const { status } = await client.request('PUT', 'course', { body: { ...report } })
          return status < 500 && status !== 429 // refused or an older server: sending the same again helps nobody
        } catch {
          return false
        }
      },
      onCourse: () => routes.courseChanged(),
      log,
    })
    const routes: RouteShare = new RouteShare({ app, pluginId: PLUGIN_ID, store, onChange: () => sync.kick(), followed: () => course.followed, log })
    const sync: Sync = new Sync({
      client,
      store,
      routes,
      tracks,
      onCommand: (command, receivedAt) => course.execute(command, receivedAt),
      now: monoNow,
      log,
      ...timing,
    })
    app.registerResourceProvider({ type: 'routes', methods: routes.methods })
    subscribePaths(app, current.unsubscribes, COURSE_NUMBERS, 1000, (d) => course.onDelta(d), log)
    subscribePaths(app, current.unsubscribes, COURSE_STATES, undefined, (d) => course.onDelta(d), log)
    // every message counts here: a route may be saved and deleted within a second
    subscribePaths(app, current.unsubscribes, ['resources.routes.*'], undefined, (d) => routes.onDelta(d), log)
    let ticking = false
    const timer = setInterval(() => {
      if (ticking) return
      ticking = true
      course
        .tick()
        .catch((err: unknown) => log(`course: ${errMessage(err)}`))
        .finally(() => {
          ticking = false
          serverMovesOn = course.serverMovesOn
        })
    }, hooks.courseMs ?? 1000)
    timer.unref?.()
    sync.start()
    return {
      stop: async () => {
        clearInterval(timer)
        await sync.stop()
        await store.save()
      },
    }
  }

  const plugin: Plugin = {
    id: PLUGIN_ID,
    name: PLUGIN_NAME,
    description: PLUGIN_DESCRIPTION,
    schema: () => (serverMovesOn ? schemaServerMovesOn : schema),
    uiSchema: () => (serverMovesOn ? uiSchemaServerMovesOn : uiSchema),

    start(rawConfig: object) {
      const { config, errors, warnings } = parseConfig(rawConfig)
      if (errors.length > 0) {
        app.setPluginError(`Not running: ${errors.join('; ')}`)
        return
      }
      const boatId = typeof app.selfId === 'string' ? app.selfId : ''
      if (!boatId) {
        app.setPluginError('Not running: vessel id not set (Server → Settings → Vessel: MMSI or UUID)')
        return
      }

      // Signal K servers without the Resources or Course API: logging only
      const canShare = typeof app.registerResourceProvider === 'function' && typeof app.activateRoute === 'function' && typeof app.getCourse === 'function'
      if (config.courseControl && !config.shareRoutes) warnings.push('Tellwind cannot start a course while "Share routes with Signal K" is off')
      else if (config.courseControl && !canShare) warnings.push('this Signal K server is too old for routes and course')

      const current: Run = { stopped: false, unsubscribes: [], ready: Promise.resolve() }
      run = current

      const intervalMs = hooks.intervalMs ?? config.intervalMinutes * 60_000
      const everyMinute = config.minuteUnderWay && config.intervalMinutes <= MINUTE_UP_TO && hooks.intervalMs === undefined && hooks.align !== false
      const sampler = new AggregatingSampler({
        stalenessMs: config.stalenessSeconds * 1000,
        batteryIds: config.batteryIds,
        intervalSeconds: Math.max(1, Math.round(intervalMs / 1000)),
      })
      const clock = new ClockGate(hooks.clockFloor ?? loadBuildFloor())
      const queue = new FileQueue(path.join(app.getDataDirPath(), 'queue'), { maxRecords: config.maxQueuedRecords })

      // --- status -----------------------------------------------------------
      let lastRecordAt: number | null = null
      let calculated: Calculated = {}
      let waitingForClock = false
      let dropped = 0
      let queueError: string | null = null
      let refreshing = false
      let refreshAgain = false
      let lastShown = ''
      const refreshStatus = async (): Promise<void> => {
        if (refreshing) {
          refreshAgain = true
          return
        }
        refreshing = true
        try {
          do {
            refreshAgain = false
            const pending = await queue.count().catch(() => 0)
            if (current.stopped) return
            const msg = formatStatus({
              uploader: uploader.state,
              pending,
              waitingForClock,
              lastRecordAt,
              clockSkewMs: clock.state(Date.now()).skewMs,
              dropped,
              queueError,
              configWarnings: warnings,
              calculated,
            })
            const key = `${msg.level}:${msg.message}`
            if (key !== lastShown) {
              lastShown = key
              if (msg.level === 'error') app.setPluginError(msg.message)
              else app.setPluginStatus(msg.message)
            }
          } while (refreshAgain)
        } finally {
          refreshing = false
        }
      }

      const uploader = new Uploader({
        serverUrl: config.serverUrl,
        apiKey: config.apiKey,
        boatId,
        schemaVersion: sampler.schemaVersion,
        batchSize: config.batchSize,
        gzip: config.gzip,
        queue,
        userAgent: `${PLUGIN_ID}/${packageVersion()}`,
        ...(hooks.baseBackoffMs !== undefined ? { baseBackoffMs: hooks.baseBackoffMs } : {}),
        log: (m) => app.debug(m),
        onChange: () => void refreshStatus(),
      })
      current.uploader = uploader

      // MMSI, call sign and dimensions from Server → Settings → Vessel, for the boat's details
      const vessel = new VesselReporter({
        serverUrl: config.serverUrl,
        apiKey: config.apiKey,
        boatId,
        read: () => readVessel((p) => app.getSelfPath(p)),
        userAgent: `${PLUGIN_ID}/${packageVersion()}`,
        ...(hooks.vesselFirstMs !== undefined ? { firstMs: hooks.vesselFirstMs } : {}),
        log: (m) => app.debug(m),
      })
      current.vessel = vessel
      vessel.start()

      const onTick = (r: TickResult) => {
        waitingForClock = r.kind === 'waitingForClock'
        if (r.kind === 'record') {
          lastRecordAt = Date.parse(r.ts)
          calculated = sampler.lastCalculated
          dropped += r.dropped
          queueError = null
          app.debug(`record ${r.ts} queued (${r.samples} samples)${r.dropped ? `, dropped ${r.dropped} oldest` : ''}`)
        } else if (r.kind === 'error') {
          queueError = errMessage(r.error)
          app.error(`Tellwind: storing record failed: ${queueError}`)
        }
        void refreshStatus()
      }

      subscribe(app, current.unsubscribes, {
        sampler,
        clock,
        batteryIds: config.batteryIds,
        monoNow: () => performance.now(),
        wallNow: Date.now,
        onError: (err) => app.debug(`subscription error: ${errMessage(err)}`),
      })

      // Queue init is async; start() must return synchronously. If stop() comes
      // first, nothing is started.
      current.ready = queue
        .init()
        .then(() => {
          if (current.stopped) return
          const scheduler = new Scheduler({
            sampler,
            clock,
            queue,
            uploader,
            intervalMs,
            ...(hooks.sampleMs !== undefined ? { sampleMs: hooks.sampleMs } : {}),
            align: hooks.align ?? true,
            underWay: everyMinute ? new UnderWay() : undefined,
            onTick,
          })
          current.scheduler = scheduler
          scheduler.start()
          void refreshStatus()
        })
        .then(async () => {
          if (current.stopped) return
          try {
            current.boat = await startBoatSync(current, config, boatId, config.shareRoutes && canShare)
          } catch (err) {
            app.error(`Tellwind: routes and course not started: ${errMessage(err)}`) // logging goes on
          }
        })
        .catch((err) => {
          if (current.stopped) return
          app.setPluginError(`Cannot open local queue in ${app.getDataDirPath()}: ${errMessage(err)}`)
        })
    },

    async stop() {
      const current = run
      run = null
      if (!current) return
      current.stopped = true
      current.unsubscribes.forEach((u) => {
        try {
          u()
        } catch {
          // ignore
        }
      })
      current.unsubscribes.length = 0
      await current.ready
      await current.scheduler?.stop()
      current.vessel?.stop()
      await current.boat?.stop()
      await current.uploader?.stop()
    },
  }
  return plugin
}
