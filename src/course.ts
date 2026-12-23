import type { CourseInfo, Delta, ServerAPI } from '@signalk/server-api'
import { distance, joinRoute, NM, toPosition, type Position } from './geo'
import { lineOf } from './routes'
import type { Command, Store } from './store'

const KNOT = NM / 3600

/** Values older than this (ms) don't count. */
const FRESH = 30_000
const NEAR_ROUTE = 5 * NM
/** Leaving: still for this long, then under way for that long (ms). */
const STILL_FOR = 5 * 60_000
const UNDERWAY_FOR = 2 * 60_000
const STILL_BELOW = 0.5 * KNOT
const UNDERWAY_ABOVE = 1 * KNOT
/** The plotter's next waypoint and Signal K's are the same within this (m): the plotter repeats our course. */
const SAME_POINT = 50
const REPORT_EVERY = 60_000
const REPORT_RETRY = 15_000

export type CommandResult =
  | 'started' | 'stopped' | 'disabled' | 'expired' | 'no_position' | 'not_near' | 'pilot_in_track_mode' | 'plotter_course'
  | 'other_course' | 'unknown_route' | 'failed'

/** As in openapi/ingest.yaml (BoatCourseReport without boatId). */
export interface CourseReport {
  control: boolean
  pilotInTrackMode: boolean
  course: {
    source: 'signalk' | 'plotter'
    routeId: string | null
    reverse: boolean
    pointIndex: number | null
    pointTotal: number | null
    position: Position | null
    name: string | null
    distance: number | null
    timeToGo: number | null
  } | null
  command: { id: string; result: CommandResult } | null
}

const POSITION = 'navigation.position'
const SOG = 'navigation.speedOverGround'
const PLOTTER = ['navigation.courseRhumbline.nextPoint.position', 'navigation.courseGreatCircle.nextPoint.position']
const PILOT = ['steering.autopilot.state', 'steering.autopilot.mode']
const DISTANCE = 'navigation.course.calcValues.distance'
const TIME_TO_GO = 'navigation.course.calcValues.timeToGo'
/** What the course needs to see on board; `navigation.course.*` only says that it may have changed. */
export const COURSE_PATHS = [POSITION, SOG, ...PLOTTER, ...PILOT, 'navigation.course.*', 'navigation.course.calcValues.*']

const isPosition = (v: unknown): v is Position =>
  !!v && typeof v === 'object' && Number.isFinite((v as Position).latitude) && Number.isFinite((v as Position).longitude)
const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)

export interface CourseOptions {
  app: ServerAPI
  store: Store
  /** The setting on the boat: without it the course is only reported. */
  control: boolean
  /** Monotonic ms. */
  now: () => number
  /** Sends a report; false when it did not arrive. */
  send: (report: CourseReport) => Promise<boolean>
  /** The followed route may have changed. */
  onCourse: () => void
  log: (msg: string) => void
}

/**
 * Signal K's course: reports it to the server and, when switched on, starts and stops it. Never engages a pilot, never
 * replaces a course of the plotter, and changes nothing while the pilot is in track mode: the boat would turn.
 */
export class Course {
  private readonly latest = new Map<string, { value: unknown; at: number }>()
  private info: CourseInfo | null = null
  private stillSince: number | null = null
  private underwaySince: number | null = null
  /** Lay still long enough: the next time under way is leaving. */
  private moored = false
  /** Under way since the course was started. */
  private sailed = false
  private followedKey = ''
  private sent = { key: '', at: -Infinity }
  private reporting: Promise<void> | null = null
  private retryAt = -Infinity
  private result: CourseReport['command'] = null
  private readonly done = new Set<string>()
  /** One start or stop at a time. */
  private acting: Promise<unknown> = Promise.resolve()

  constructor(private readonly o: CourseOptions) {}

  onDelta(delta: Delta): void {
    for (const update of delta?.updates ?? []) {
      if (!update || !('values' in update) || !Array.isArray(update.values)) continue
      for (const pv of update.values as Array<{ path: string; value: unknown; state?: { timedOut?: boolean } }>) {
        if (typeof pv?.path !== 'string') continue
        this.latest.set(pv.path, { value: pv.state?.timedOut ? null : pv.value, at: this.o.now() })
      }
    }
  }

  private fresh(path: string): unknown {
    const v = this.latest.get(path)
    return v && this.o.now() - v.at <= FRESH ? v.value : undefined
  }

  private get position(): Position | null {
    const p = this.fresh(POSITION)
    return isPosition(p) ? p : null
  }

  /** The last state known counts, however old: when in doubt nothing is changed. */
  private get pilotInTrackMode(): boolean {
    return PILOT.some((p) => ['route', 'track', 'nav'].includes(String(this.latest.get(p)?.value ?? '').toLowerCase()))
  }

  /**
   * The plotter follows a course of its own. It sends its next waypoint while it does, but also while it follows ours:
   * then both are the same point.
   */
  private get plotterCourse(): boolean {
    const next = PLOTTER.map((p) => this.fresh(p)).find(isPosition)
    if (!next) return false
    const ours = this.info?.activeRoute ? this.info.nextPoint?.position : undefined
    return !ours || distance(next, ours) > SAME_POINT
  }

  /** The id of the route Signal K follows, null without one. */
  get followed(): string | null {
    return this.info?.activeRoute?.href?.split('/').pop()?.toLowerCase() ?? null
  }

  private async readCourse(): Promise<void> {
    this.info = await this.o.app.getCourse()
    const key = this.info?.activeRoute ? `${this.followed} ${this.info.activeRoute.reverse}` : ''
    if (key === this.followedKey) return
    this.followedKey = key
    this.sailed = false
    this.o.onCourse()
  }

  /** Once a second. */
  async tick(): Promise<void> {
    try {
      await this.readCourse()
    } catch (err) {
      this.o.log(`course not read: ${(err as Error).message}`)
      return
    }
    await this.watchMovement()
    void this.report() // the network may be slow or gone: movement is watched on
  }

  private async watchMovement(): Promise<void> {
    const now = this.o.now()
    const sog = this.fresh(SOG)
    if (typeof sog !== 'number') {
      this.stillSince = this.underwaySince = null
      return
    }
    this.stillSince = sog < STILL_BELOW ? (this.stillSince ?? now) : null
    this.underwaySince = sog > UNDERWAY_ABOVE ? (this.underwaySince ?? now) : null
    if (this.stillSince !== null && now - this.stillSince >= STILL_FOR) {
      this.moored = true
      await this.arrive()
    }
    if (this.underwaySince !== null && now - this.underwaySince >= UNDERWAY_FOR) {
      this.sailed = true
      if (this.moored) {
        this.moored = false // one try, whatever comes of it: later the button is the way
        await this.leave()
      }
    }
  }

  private async leave(): Promise<void> {
    const { state } = this.o.store
    const d = state.destination
    if (!this.o.control || !d || state.startedFor === d.setAt || this.info?.nextPoint) return
    const result = await this.start(d.routeId, d.reverse, d.along, false)
    this.o.log(`left with a destination: ${result}`)
    if (result !== 'started') return
    state.startedFor = d.setAt
    await this.o.store.save()
  }

  /** Signal K never ends a route by itself: done when the boat has sailed it and lies still at its end. */
  private async arrive(): Promise<void> {
    const route = this.info?.activeRoute
    const known = this.followed ? this.route(this.followed) : undefined
    if (!this.o.control || !this.sailed || !route || !known || !this.position || route.pointIndex !== route.pointTotal - 1) return
    const end = toPosition(known.coordinates[route.reverse ? 0 : known.coordinates.length - 1]!)
    if (distance(this.position, end) > Math.min(NM, Math.max(300, known.distance / 4))) return
    this.o.log(`arrived: ${await this.stop()}`)
  }

  /** A route of the plan, also by the id another provider has it under. */
  private route(id: string) {
    const { routes, aliases } = this.o.store.state
    return routes[aliases[id] ?? id]
  }

  start(routeId: string, reverse: boolean, along: number | null, replace: boolean): Promise<CommandResult> {
    return this.act(async () => {
      if (!this.route(routeId)) return 'unknown_route'
      const position = this.position
      if (!position) return 'no_position'
      if (this.pilotInTrackMode) return 'pilot_in_track_mode'
      if (this.plotterCourse) return 'plotter_course'
      if (this.info?.nextPoint) {
        if (this.followed === routeId && !!this.info.activeRoute?.reverse === reverse) return 'started'
        if (!replace) return 'other_course'
      }
      // the line as Signal K will follow it
      const line = lineOf(await this.o.app.resourcesApi.getResource('routes', routeId))
      if (!line) return 'unknown_route'
      const { pointIndex, offset } = joinRoute(reverse ? [...line].reverse() : line, position, along ?? 0)
      if (offset > NEAR_ROUTE) return 'not_near'
      if (this.pilotInTrackMode) return 'pilot_in_track_mode' // reading the route took a moment
      await this.o.app.activateRoute({ href: `/resources/routes/${routeId}`, reverse, pointIndex })
      await this.readCourse()
      return this.followed === routeId ? 'started' : 'failed'
    })
  }

  stop(): Promise<CommandResult> {
    return this.act(async () => {
      if (this.pilotInTrackMode) return 'pilot_in_track_mode'
      if (this.plotterCourse) return 'plotter_course'
      if (!this.info?.nextPoint) return 'stopped'
      await this.o.app.clearDestination()
      await this.readCourse()
      return this.info?.nextPoint ? 'failed' : 'stopped'
    })
  }

  private act(fn: () => Promise<CommandResult>): Promise<CommandResult> {
    const run = this.acting.then(async (): Promise<CommandResult> => {
      if (!this.o.control) return 'disabled'
      try {
        await this.readCourse()
        return await fn()
      } catch (err) {
        this.o.log(`course not changed: ${(err as Error).message}`)
        return 'failed'
      }
    })
    this.acting = run
    return run
  }

  /** Carries out a command once. `receivedAt`: when its answer came (monotonic); it is void after its time. */
  async execute(c: Command, receivedAt: number): Promise<void> {
    if (this.done.has(c.id)) return
    this.done.add(c.id)
    let result: CommandResult
    if (this.o.now() - receivedAt > c.expiresInSeconds * 1000) result = 'expired'
    else if (c.action === 'stop') result = await this.stop()
    else result = c.routeId ? await this.start(c.routeId, c.reverse, c.along, c.replace) : 'unknown_route'
    this.o.log(`${c.action} asked for in Tellwind: ${result}`)
    this.result = { id: c.id, result }
    this.retryAt = -Infinity
    await this.reporting
    await this.report()
  }

  /** The course as it is now. */
  current(): CourseReport {
    const base = { control: this.o.control, pilotInTrackMode: this.pilotInTrackMode, command: this.result }
    const next = this.info?.nextPoint
    if (!next) {
      // Signal K may be set to ignore the plotter's course
      const own = this.plotterCourse ? (PLOTTER.map((p) => this.fresh(p)).find(isPosition) ?? null) : null
      return { ...base, course: own && { source: 'plotter', routeId: null, reverse: false, pointIndex: null, pointTotal: null, position: own, name: null, distance: null, timeToGo: null } }
    }
    const route = this.info?.activeRoute ?? null
    const repeated = PLOTTER.map((p) => this.fresh(p)).find(isPosition)
    return {
      ...base,
      course: {
        source: !route && repeated && isPosition(next.position) && distance(repeated, next.position) <= SAME_POINT ? 'plotter' : 'signalk',
        routeId: this.followed ? (this.route(this.followed)?.id ?? null) : null,
        reverse: !!route?.reverse,
        pointIndex: route ? route.pointIndex : null,
        pointTotal: route && route.pointTotal > 0 ? route.pointTotal : null,
        position: isPosition(next.position) ? { latitude: next.position.latitude, longitude: next.position.longitude } : null,
        name: typeof next.name === 'string' && next.name ? next.name.slice(0, 200) : null,
        distance: positive(this.fresh(DISTANCE)),
        timeToGo: positive(this.fresh(TIME_TO_GO)),
      },
    }
  }

  /** Sends the report when something but the numbers changed, and once a minute while a course is active. */
  private report(): Promise<void> {
    if (this.o.now() < this.retryAt) return Promise.resolve()
    this.reporting ??= this.sendReport().finally(() => (this.reporting = null))
    return this.reporting
  }

  private async sendReport(): Promise<void> {
    const report = this.current()
    const { course } = report
    const key = JSON.stringify({ ...report, course: course && { ...course, distance: 0, timeToGo: 0 } })
    const waited = this.o.now() - this.sent.at
    if (key === this.sent.key && !(course && waited >= REPORT_EVERY)) return
    if (await this.o.send(report)) {
      if (this.result?.id === report.command?.id) this.result = null
      // the result is told: without it the report is the same
      this.sent = { key: JSON.stringify({ ...JSON.parse(key), command: null }), at: this.o.now() }
    } else this.retryAt = this.o.now() + REPORT_RETRY
  }
}
