import type { CourseInfo, Delta, ServerAPI } from '@signalk/server-api'
import { Advance, arrivalCircle } from './advance'
import { type Coordinate, distance, joinRoute, NM, toPosition, type Position } from './geo'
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
  | 'started' | 'stopped' | 'disabled' | 'expired' | 'no_position' | 'not_near' | 'pilot_in_track_mode' | 'pilot_mode_unknown' | 'plotter_course'
  | 'other_course' | 'unknown_route' | 'failed'

/** As in openapi/ingest.yaml (BoatCourseReport without boatId). */
export interface CourseReport {
  control: boolean
  pilotInTrackMode: boolean
  pilotModeUnknown: boolean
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
const PILOT_STATE = 'steering.autopilot.state'
const PILOT = [PILOT_STATE, 'steering.autopilot.mode']
/**
 * Words for the pilot steering along the course, and for its other modes; with any other word its mode is unknown.
 * `gps`: older pypilots follow a route in it (newer ones in `nav`).
 */
const TRACK = ['route', 'track', 'nav', 'navigation', 'gps']
/** Not steering, whatever mode is selected. */
const OFF = ['standby', 'off', 'disabled']
const NO_TRACK = [...OFF, 'manual', 'auto', 'compass', 'heading', 'nodrift', 'wind', 'vane', 'true wind', 'depthcontour', 'directcontrol']
const DISTANCE = 'navigation.course.calcValues.distance'
const TIME_TO_GO = 'navigation.course.calcValues.timeToGo'
/** Many a second: one of them will do. */
export const COURSE_NUMBERS = [POSITION, SOG, DISTANCE, TIME_TO_GO]
/**
 * What the plotter and the pilot do: every message of every source. Signal K drops what follows within a `minPeriod`,
 * also the last word, and otherwise passes on the preferred source only.
 */
export const COURSE_STATES = [...PLOTTER, ...PILOT]
/** Signal K's own course, repeated on the plotter's paths. */
const ECHO = 'courseApi'

const isPosition = (v: unknown): v is Position =>
  !!v && typeof v === 'object' && Number.isFinite((v as Position).latitude) && Number.isFinite((v as Position).longitude)
const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)

/** Signal K tells of an arrival (an alert, which plotters may show too) only with a circle. */
const circleAt = (points: readonly Coordinate[], i: number): number => {
  const at = (n: number) => (points[n] ? toPosition(points[n]!) : null)
  return Math.round(arrivalCircle(at(i - 1), at(i)!, at(i + 1)))
}

export interface CourseOptions {
  app: ServerAPI
  store: Store
  /** The setting on the boat: without it the course is only reported. */
  control: boolean
  /** The setting on the boat: move on to the next waypoint, whatever the pilot does. */
  advanceWaypoints: boolean
  /** The setting on the boat: no pilot, or one that does not tell its mode. */
  ignoreUnknownPilot: boolean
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
 * replaces a course of the plotter, and starts or stops nothing while the pilot is in track mode: the boat would turn.
 */
export class Course {
  private readonly latest = new Map<string, { value: unknown; at: number }>()
  /** The plotter's and the pilot's paths, by source. */
  private readonly states = new Map<string, Map<string, { value: unknown; at: number }>>()
  private info: CourseInfo | null = null
  private stillSince: number | null = null
  private underwaySince: number | null = null
  /** Lay still long enough: the next time under way is leaving. */
  private moored = false
  /** Under way since the course was started. */
  private sailed = false
  private followedKey = ''
  private readonly advance = new Advance()
  /** The followed line in the direction sailed, as Signal K has it. */
  private line: { key: string; points: Coordinate[] } | null = null
  /** The waypoint just left: a plotter that repeats the course may still show it. */
  private left: Position | null = null
  private sent = { key: '', at: -Infinity, timed: false }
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
      const source = String(update.$source ?? '')
      for (const pv of update.values as Array<{ path: string; value: unknown; state?: { timedOut?: boolean } }>) {
        if (typeof pv?.path !== 'string') continue
        const seen = { value: pv.state?.timedOut ? null : pv.value, at: this.o.now() }
        if (!COURSE_STATES.includes(pv.path)) this.latest.set(pv.path, seen)
        else if (source !== ECHO) this.statesOf(pv.path).set(source, seen)
      }
    }
  }

  private statesOf(path: string) {
    let of = this.states.get(path)
    if (!of) this.states.set(path, (of = new Map()))
    return of
  }

  /** The next waypoints plotters send now. */
  private get plotterPoints(): Position[] {
    return PLOTTER.flatMap((p) => [...this.statesOf(p).values()])
      .filter((s) => this.o.now() - s.at <= FRESH)
      .map((s) => s.value)
      .filter(isPosition)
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
    return [...this.pilotWords.values()].some((words) => words.some((w) => TRACK.includes(w)))
  }

  /** What each source says of the pilot, in the words it used last. */
  private get pilotWords(): Map<string, string[]> {
    const by = new Map<string, string[]>()
    for (const p of PILOT) {
      for (const [source, { value }] of this.statesOf(p)) {
        if (p !== PILOT_STATE && by.get(source)?.some((w) => OFF.includes(w))) continue
        if (typeof value === 'string' && value) by.set(source, [...(by.get(source) ?? []), value.toLowerCase()])
      }
    }
    return by
  }

  /** Nobody says what the pilot does, or somebody says it in unknown words: it may be in track mode. */
  private get pilotModeUnknown(): boolean {
    if (this.o.ignoreUnknownPilot) return false
    const said = [...this.pilotWords.values()]
    return said.length === 0 || said.some((words) => !words.some((w) => TRACK.includes(w) || NO_TRACK.includes(w)))
  }

  /** Newer Signal K servers move a route on by themselves, whatever the pilot does, unless told not to (`autoAdvance`). */
  get serverMovesOn(): boolean {
    const mode = (this.info as { autoAdvance?: unknown } | null)?.autoAdvance
    return mode !== undefined && mode !== 'off'
  }

  /**
   * The plotter follows a course of its own. It sends its next waypoint while it does, but also while it follows ours:
   * then both are the same point.
   */
  private get plotterCourse(): boolean {
    const ours = this.info?.activeRoute ? this.info.nextPoint?.position : undefined
    return this.plotterPoints.some((p) => ![ours, isPosition(ours) ? this.left : null].some((o) => isPosition(o) && distance(p, o) <= SAME_POINT))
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
    this.left = null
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
    await this.moveOn()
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
      // the pilot is often switched on only outside the harbour: until its mode is known, leaving waits
      if (this.moored && !(this.o.control && this.pilotModeUnknown)) {
        this.moored = false // one try, whatever comes of it: later the button is the way
        await this.leave()
      }
    }
  }

  /**
   * On to the next waypoint, for a course started by Tellwind: only with the setting, as a pilot in Track mode may turn
   * the boat, and not where Signal K does it itself.
   */
  private async moveOn(): Promise<void> {
    const route = this.info?.activeRoute
    const fix = this.latest.get(POSITION)
    const position = this.position
    const { state } = this.o.store
    if (!this.o.control || !this.o.advanceWaypoints || !route || !fix || !position || !state.following || this.serverMovesOn) return
    if (state.following !== this.followedKey) {
      state.following = null // somebody chose another route
      await this.o.store.save()
      return
    }
    if (route.pointIndex === null) return
    const key = this.followedKey
    if (this.line?.key !== key) {
      try {
        const line = lineOf(await this.o.app.resourcesApi.getResource('routes', this.followed!))
        if (!line) return
        this.line = { key, points: route.reverse ? [...line].reverse() : line }
      } catch (err) {
        this.o.log(`route not read: ${(err as Error).message}`)
        return
      }
    }
    const { points } = this.line
    if (points.length !== route.pointTotal) return
    const start = this.info?.previousPoint?.position
    const from = route.pointIndex
    // also while the plotter has a course: the closest it came to the waypoint counts afterwards
    const to = this.advance.next(key, points, from, isPosition(start) ? start : null, position, fix.at)
    if (to === from || this.plotterCourse) return
    const point = this.info?.nextPoint?.position
    const result = await this.act(async () => {
      // meanwhile stopped, changed, or moved on by someone on board
      if (this.followedKey !== key || this.info?.activeRoute?.pointIndex !== from) return 'other_course'
      await this.o.app.activateRoute({ href: route.href, reverse: !!route.reverse, pointIndex: to, arrivalCircle: circleAt(points, to) })
      this.left = isPosition(point) ? point : null
      await this.readCourse()
      return 'started'
    })
    this.o.log(`waypoint ${from + 1} done, on to ${to + 1}: ${result}`)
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
      if (this.pilotModeUnknown) return 'pilot_mode_unknown'
      if (this.plotterCourse) return 'plotter_course'
      if (this.info?.nextPoint) {
        if (this.followed === routeId && !!this.info.activeRoute?.reverse === reverse) return this.started()
        if (!replace) return 'other_course'
      }
      // the line as Signal K will follow it
      const line = lineOf(await this.o.app.resourcesApi.getResource('routes', routeId))
      if (!line) return 'unknown_route'
      const points = reverse ? [...line].reverse() : line
      const { pointIndex, offset } = joinRoute(points, position, along ?? 0)
      if (offset > NEAR_ROUTE) return 'not_near'
      if (this.pilotInTrackMode) return 'pilot_in_track_mode' // reading the route took a moment
      await this.o.app.activateRoute({ href: `/resources/routes/${routeId}`, reverse, pointIndex, arrivalCircle: circleAt(points, pointIndex) })
      await this.readCourse()
      return this.followed === routeId ? this.started() : 'failed'
    })
  }

  private async started(): Promise<CommandResult> {
    this.line = null
    this.advance.started()
    this.o.store.state.following = this.followedKey
    await this.o.store.save()
    return 'started'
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

  /**
   * How far the next waypoint is and how long it takes. Signal K works the time out a moment after a waypoint has
   * changed: until its distance is the one to this waypoint, its time is the last one's.
   */
  private toGo(point: Position | null): { distance: number | null; timeToGo: number | null } {
    const boat = this.position
    if (!boat || !point) return { distance: null, timeToGo: null }
    const own = distance(boat, point)
    const theirs = positive(this.fresh(DISTANCE))
    const same = theirs !== null && Math.abs(theirs - own) <= 100 + own * 0.02
    return { distance: own, timeToGo: same ? positive(this.fresh(TIME_TO_GO)) : null }
  }

  /** The course as it is now. */
  current(): CourseReport {
    const base = { control: this.o.control, pilotInTrackMode: this.pilotInTrackMode, pilotModeUnknown: this.pilotModeUnknown, command: this.result }
    const next = this.info?.nextPoint
    if (!next) {
      // Signal K may be set to ignore the plotter's course
      const own = this.plotterPoints[0] ?? null
      return { ...base, course: own && { source: 'plotter', routeId: null, reverse: false, pointIndex: null, pointTotal: null, position: own, name: null, distance: null, timeToGo: null } }
    }
    const route = this.info?.activeRoute ?? null
    const point = isPosition(next.position) ? next.position : null
    return {
      ...base,
      course: {
        source: !route && point && this.plotterPoints.some((p) => distance(p, point) <= SAME_POINT) ? 'plotter' : 'signalk',
        routeId: this.followed ? (this.route(this.followed)?.id ?? null) : null,
        reverse: !!route?.reverse,
        pointIndex: route ? route.pointIndex : null,
        pointTotal: route && route.pointTotal > 0 ? route.pointTotal : null,
        position: point && { latitude: point.latitude, longitude: point.longitude },
        name: typeof next.name === 'string' && next.name ? next.name.slice(0, 200) : null,
        ...this.toGo(point),
      },
    }
  }

  /** Sends the report when something but the numbers changed, once the time to go is known, and once a minute while a course is active. */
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
    const timed = course?.timeToGo != null
    const due = !!course && waited >= (timed && !this.sent.timed ? REPORT_RETRY : REPORT_EVERY)
    if (key === this.sent.key && !due) return
    if (await this.o.send(report)) {
      if (this.result?.id === report.command?.id) this.result = null
      // the result is told: without it the report is the same
      this.sent = { key: JSON.stringify({ ...JSON.parse(key), command: null }), at: this.o.now(), timed }
    } else this.retryAt = this.o.now() + REPORT_RETRY
  }
}
