import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Plugin, ServerAPI, Unsubscribes } from '@signalk/server-api'
import { ClockGate, loadBuildFloor } from './clock'
import { parseConfig, PLUGIN_DESCRIPTION, schema, uiSchema } from './config'
import { FileQueue } from './queue'
import { AggregatingSampler, type Calculated } from './sampler'
import { Scheduler, type TickResult } from './scheduler'
import { formatStatus } from './status'
import { subscribe } from './subscription'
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
  ready: Promise<void>
}

/**
 * Signal K plugin factory. Signal K calls this with the server API and expects
 * a Plugin object back.
 */
export function createPlugin(app: ServerAPI, hooks: PluginTestHooks = {}): Plugin {
  let run: Run | null = null

  const plugin: Plugin = {
    id: PLUGIN_ID,
    name: PLUGIN_NAME,
    description: PLUGIN_DESCRIPTION,
    schema: () => schema,
    uiSchema: () => uiSchema,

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

      const current: Run = { stopped: false, unsubscribes: [], ready: Promise.resolve() }
      run = current

      const intervalMs = hooks.intervalMs ?? config.intervalMinutes * 60_000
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
            onTick,
          })
          current.scheduler = scheduler
          scheduler.start()
          void refreshStatus()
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
      await current.uploader?.stop()
    },
  }
  return plugin
}
