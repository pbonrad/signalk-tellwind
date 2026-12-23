import { Temporal } from '@js-temporal/polyfill'
import type { ServerAPI } from '@signalk/server-api'
import type { TrackApi, TrackFeature } from '@signalk/server-api/tracks'
import type { BoatClient } from './client'
import { backoffDelay } from './uploader'

/** The server's request (contract 2.4): the times it has no records for, oldest first; from null = since the beginning. */
export interface TracksWanted {
  requestId: string
  gaps: Array<{ from: string | null; to: string }>
}

/** `[ms since 1970, longitude, latitude]` */
export type TrackPoint = [number, number, number]
type Problem = 'unsupported' | 'no_provider' | 'failed'

const PART = 5000
/** Finer than Tellwind's own records, and few enough points for a slow link. */
const RESOLUTION = Temporal.Duration.from({ seconds: 30 })
/** Read at most this much at once (ms): a provider may simplify an answer that gets too large. */
const WINDOW = 30 * 86_400_000

const instant = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms)

/** The own vessel's points with their times; tracks without times, or of others, can't be placed. */
export function pointsOf(features: TrackFeature[], from: number, to: number): TrackPoint[] {
  const points: TrackPoint[] = []
  for (const { geometry, properties } of features) {
    if (!properties?.isSelf || !geometry || !properties.coordTimes) continue
    geometry.coordinates.forEach((segment, i) =>
      segment.forEach(([lon, lat], j) => {
        const ts = Date.parse(properties.coordTimes?.[i]?.[j] ?? '')
        if (!(ts >= from && ts <= to) || !(Math.abs(lon) <= 180) || !(Math.abs(lat) <= 90)) return
        points.push([ts, lon, lat])
      }),
    )
  }
  return points.sort((a, b) => a[0] - b[0])
}

/** The request is answered, replaced or refused: nothing more to send. */
class Over extends Error {}

export interface TrackSenderOptions {
  app: ServerAPI
  client: BoatClient
  log: (msg: string) => void
  baseBackoffMs?: number
  random?: () => number
}

/**
 * Sends the positions other plugins on board recorded (Signal K's Track API, e.g. @signalk/tracks-plugin) when the
 * server asks for them. Only reads; nothing in Signal K changes. One request at a time, a newer one replaces it.
 */
export class TrackSender {
  private current: { id: string; abort: AbortController; running: Promise<void> } | null = null
  /** Answered already: the plan may still name it for a moment. */
  private answered: string | null = null
  private stopped = false

  constructor(private readonly o: TrackSenderOptions) {}

  /** What the latest plan asks for. */
  want(wanted: TracksWanted | null): void {
    if (this.stopped || (wanted && wanted.requestId === this.current?.id)) return
    this.current?.abort.abort()
    this.current = null
    if (!wanted || wanted.requestId === this.answered) return
    const abort = new AbortController()
    const id = wanted.requestId
    const running = this.run(wanted, abort.signal).finally(() => {
      if (this.current?.id === id) this.current = null
    })
    this.current = { id, abort, running }
  }

  async stop(): Promise<void> {
    this.stopped = true
    const running = this.current?.running
    this.current?.abort.abort()
    await running
  }

  /** Until it is answered; what has arrived is not sent again after a failure. */
  private async run(wanted: TracksWanted, signal: AbortSignal): Promise<void> {
    const progress = { sentTo: -Infinity }
    for (let failures = 1; !signal.aborted; failures++) {
      const before = progress.sentTo
      try {
        await this.answer(wanted, progress, signal)
        this.answered = wanted.requestId
        return
      } catch (err) {
        if (signal.aborted) return
        if (err instanceof Over) {
          this.answered = wanted.requestId
          this.o.log(`tracks: ${err.message}`)
          return
        }
        if (progress.sentTo > before) failures = 1
        const delay = backoffDelay(failures, this.o.baseBackoffMs ?? 5_000, 5 * 60_000, this.o.random ?? Math.random)
        this.o.log(`tracks: ${(err as Error).message}; again in ${Math.round(delay / 1000)} s`)
        await pause(delay, signal)
      }
    }
  }

  private async answer({ requestId, gaps }: TracksWanted, progress: { sentTo: number }, signal: AbortSignal): Promise<void> {
    const send = async (points: TrackPoint[], done: boolean, problem: Problem | null = null) => {
      const { status } = await this.o.client.request('PUT', 'tracks', { body: { requestId, points, done, problem } })
      if (status === 429 || status >= 500) throw new Error(`HTTP ${status}`)
      if (status !== 204) throw new Over(`not taken by the server (HTTP ${status})`)
      const last = points.at(-1)
      if (last) progress.sentTo = last[0]
    }

    if (typeof this.o.app.getTrackApi !== 'function') return send([], true, 'unsupported')
    let api: TrackApi
    try {
      api = await unlessAborted(this.o.app.getTrackApi(), signal)
    } catch (err) {
      if (signal.aborted) throw err
      return send([], true, 'no_provider')
    }

    let waiting: TrackPoint[] = []
    let total = 0
    let first: number | null | undefined
    for (const gap of gaps) {
      const to = Date.parse(gap.to)
      let from = gap.from === null ? null : Date.parse(gap.from)
      if (to <= progress.sentTo) continue
      try {
        if (from === null) {
          first ??= await unlessAborted(firstTime(api, to), signal)
          if (first === null) continue
          from = first
        }
      } catch (err) {
        if (signal.aborted) throw err
        return this.failed(err, send)
      }
      // from the last point sent: that one again does no harm
      for (let start = Math.max(from, progress.sentTo); start < to; start += WINDOW) {
        const end = Math.min(start + WINDOW, to)
        let points: TrackPoint[]
        try {
          points = pointsOf((await unlessAborted(api.getTracks({ from: instant(start), to: instant(end), resolution: RESOLUTION, times: true }), signal)).features, start, end)
        } catch (err) {
          if (signal.aborted) throw err
          return this.failed(err, send)
        }
        if (signal.aborted) return
        total += points.length
        waiting = waiting.concat(points)
        while (waiting.length >= PART) {
          await send(waiting.slice(0, PART), false)
          waiting = waiting.slice(PART)
        }
      }
    }
    await send(waiting, true)
    this.o.log(`tracks: ${total} positions recorded in Signal K sent`)
  }

  private failed(err: unknown, send: (points: TrackPoint[], done: boolean, problem: Problem) => Promise<void>): Promise<void> {
    this.o.log(`tracks on board not read: ${(err as Error)?.message ?? err}`)
    return send([], true, 'failed')
  }
}

/** When the own vessel's recording begins (ms); null: nothing before `to`. */
async function firstTime(api: TrackApi, to: number): Promise<number | null> {
  const { features } = await api.getTracks({ from: instant(0), to: instant(to), geometry: false })
  const times = features.filter((f) => f.properties?.isSelf).map((f) => Date.parse(f.properties.from ?? '')).filter(Number.isFinite)
  return times.length ? Math.min(...times) : null
}

/** Another plugin that never answers must not hold up stopping this one. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Error('stopped'))
    if (signal.aborted) return stop()
    signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}
