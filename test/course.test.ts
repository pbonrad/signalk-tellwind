import * as path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { Course, type CourseReport } from '../src/course'
import { RouteShare } from '../src/routes'
import { type Command, Store, type StoredRoute } from '../src/store'
import { validator } from './helpers/contract'
import { createFakeSignalK } from './helpers/fakeSignalK'

const R1 = '11111111-1111-4111-8111-111111111111'
const R2 = '22222222-2222-4222-8222-222222222222'
const KNOT = 1852 / 3600
const line = [[10, 54], [10, 54.05], [10, 54.2]]
const route = (id: string, over: Partial<StoredRoute> = {}): StoredRoute => ({
  id, name: 'A - B', hash: id.slice(0, 4), provider: null, startName: 'A', endName: 'B', distance: 22_000, coordinates: line, ...over,
})
const validReport = validator('BoatCourseReport')

function setup(control = true, advanceInTrackMode = false, pilot: string | null = 'standby', ignoreUnknownPilot = false) {
  const sk = createFakeSignalK()
  const store = new Store(path.join(sk.dataDir, 'routes.json'))
  store.state.routes = { [R1]: route(R1), [R2]: route(R2, { coordinates: [[10, 54], [10.1, 54], [10.2, 54]] }) }
  let now = 1_000_000
  let online = true
  const sent: CourseReport[] = []
  const course: Course = new Course({
    app: sk.app, store, control, advanceInTrackMode, ignoreUnknownPilot, now: () => now,
    send: async (r) => {
      expect(validReport({ boatId: 'urn:b', ...r })).toBeNull()
      if (online) sent.push(structuredClone(r))
      return online
    },
    onCourse: () => routes.courseChanged(),
    log: () => {},
  })
  const routes: RouteShare = new RouteShare({ app: sk.app, pluginId: 'signalk-tellwind', store, onChange: () => {}, followed: () => course.followed, log: () => {} })
  sk.app.registerResourceProvider({ type: 'routes', methods: routes.methods })
  const see = (values: Record<string, unknown>) => course.onDelta({ updates: [{ values: Object.entries(values).map(([p, value]) => ({ path: p, value })) }] } as never)
  /** Seconds pass at this speed (m/s), a tick each. */
  const sail = async (seconds: number, sog: number, latitude = 53.999) => {
    for (let i = 0; i < seconds; i += 5) {
      now += 5000
      see({ 'navigation.speedOverGround': sog, 'navigation.position': { latitude, longitude: 10 } })
      await course.tick()
    }
  }
  see({ 'navigation.position': { latitude: 53.999, longitude: 10 } })
  if (pilot) see({ 'steering.autopilot.state': pilot })
  return { sk, store, course, routes, sent, see, sail, pass: (s: number) => (now += s * 1000), at: () => now, setOnline: (v: boolean) => (online = v) }
}
const bound = (over = {}) => ({ routeId: R1, reverse: false, setAt: '2026-12-23T09:00:00.000Z', along: 0, ...over })
const PLOTTER = 'navigation.courseRhumbline.nextPoint.position'
let command: Command
let n = 0
beforeEach(() => {
  command = { id: `c${++n}`, action: 'start', routeId: R1, reverse: false, along: 0, replace: false, expiresInSeconds: 120 }
})

describe('starting a course', () => {
  it('activates the route at the waypoint ahead and reports it', async () => {
    const t = setup()
    await t.course.execute(command, t.at())
    expect(t.sk.course.activated).toEqual([{ href: `/resources/routes/${R1}`, reverse: false, pointIndex: 0, arrivalCircle: 93 }])
    expect(t.sent.at(-1)).toMatchObject({ control: true, course: { source: 'signalk', routeId: R1, pointIndex: 0, pointTotal: 3 }, command: { id: command.id, result: 'started' } })
    await t.course.execute(command, t.at()) // the same command again: once is enough
    expect(t.sk.course.activated).toHaveLength(1)
  })

  it('reversed and midway', async () => {
    const t = setup()
    t.see({ 'navigation.position': { latitude: 54.1, longitude: 10.001 } })
    expect(await t.course.start(R1, true, null, false)).toBe('started')
    expect(t.sk.course.activated[0]).toMatchObject({ reverse: true, pointIndex: 1 })
  })

  const refused: Array<[string, string, (t: ReturnType<typeof setup>) => void, Partial<Command>?]> = [
    ['the pilot is in track mode', 'pilot_in_track_mode', (t) => t.see({ 'steering.autopilot.state': 'route' })],
    ['pypilot steers by gps, perhaps along a route', 'pilot_in_track_mode', (t) => t.see({ 'steering.autopilot.state': 'gps' })],
    ['the pilot is switched on with the mode nav', 'pilot_in_track_mode', (t) => t.see({ 'steering.autopilot.state': 'enabled', 'steering.autopilot.mode': 'nav' })],
    ['the pilot was in track mode when last heard', 'pilot_in_track_mode', (t) => { t.see({ 'steering.autopilot.state': 'route' }); t.pass(3600); t.see({ 'navigation.position': { latitude: 54, longitude: 10 } }) }],
    ['the plotter follows its own course, even asked to replace', 'plotter_course', (t) => t.see({ [PLOTTER]: { latitude: 55, longitude: 11 } }), { replace: true }],
    ['another course is active', 'other_course', (t) => { t.sk.course.info = { activeRoute: null, nextPoint: { position: { latitude: 55, longitude: 11 } } } }],
    ['there is no position', 'no_position', (t) => t.see({ 'navigation.position': null })],
    ['the position is old', 'no_position', (t) => t.pass(60)],
    ['the boat is far from the route', 'not_near', (t) => t.see({ 'navigation.position': { latitude: 53.8, longitude: 10 } })],
    ['the route is unknown', 'unknown_route', () => {}, { routeId: '33333333-3333-4333-8333-333333333333' }],
    ['its time is over', 'expired', () => {}, { expiresInSeconds: -1 }],
  ]
  for (const [name, result, prepare, over] of refused) {
    it(`not when ${name}`, async () => {
      const t = setup()
      prepare(t)
      await t.course.execute({ ...command, ...over }, t.at())
      expect(t.sk.course.activated).toEqual([])
      expect(t.sent.at(-1)!.command).toEqual({ id: command.id, result })
    })
  }

  it('not when switched off on the boat, nor by leaving', async () => {
    const t = setup(false)
    t.store.state.destination = bound()
    await t.course.execute(command, t.at())
    expect(t.sent.at(-1)).toMatchObject({ control: false, command: { result: 'disabled' } })
    await t.sail(400, 0)
    await t.sail(200, 3)
    expect(t.sk.course.activated).toEqual([])
  })

  it('replaces another course of Signal K when told to, also while the plotter repeats ours', async () => {
    const t = setup()
    await t.course.start(R1, false, 0, false)
    t.see({ [PLOTTER]: { latitude: 54, longitude: 10 } }) // our next waypoint, sent back by the plotter
    expect(await t.course.start(R2, false, 0, false)).toBe('other_course')
    expect(await t.course.start(R2, false, 0, true)).toBe('started')
  })

  it('fails without harm when Signal K refuses', async () => {
    const t = setup()
    ;(t.sk.app as any).activateRoute = async () => {
      throw new Error('no')
    }
    await t.course.execute(command, t.at())
    expect(t.sent.at(-1)!.command!.result).toBe('failed')
  })
})

describe('stopping a course', () => {
  it('ends ours; not with the pilot in track mode, not the plotter\'s', async () => {
    const t = setup()
    await t.course.start(R1, false, 0, false)
    t.see({ 'steering.autopilot.state': 'route' })
    expect(await t.course.stop()).toBe('pilot_in_track_mode')
    t.see({ 'steering.autopilot.state': 'standby', [PLOTTER]: { latitude: 55, longitude: 11 } })
    expect(await t.course.stop()).toBe('plotter_course')
    t.see({ [PLOTTER]: null })
    expect(await t.course.stop()).toBe('stopped')
    expect(t.sk.course.cleared).toBe(1)
  })
})

describe('leaving', () => {
  it('starts the destination once the boat is under way, without internet too', async () => {
    const t = setup()
    t.setOnline(false)
    t.store.state.destination = bound()
    await t.sail(310, 0.1)
    await t.sail(100, 2)
    expect(t.sk.course.activated).toEqual([])
    await t.sail(30, 2)
    expect(t.sk.course.activated).toHaveLength(1)
    // stopped on board, a break, and on: not again for the same destination
    t.sk.course.info = { activeRoute: null, nextPoint: null }
    await t.sail(400, 0)
    await t.sail(200, 2)
    expect(t.sk.course.activated).toHaveLength(1)
    t.store.state.destination = bound({ setAt: '2026-12-24T09:00:00.000Z' })
    await t.sail(400, 0)
    await t.sail(200, 2)
    expect(t.sk.course.activated).toHaveLength(2)
  })

  it('not after a start of the plugin under way, for a destination set later, or slower than 1 kn', async () => {
    const t = setup()
    t.store.state.destination = bound()
    await t.sail(600, 2) // never seen lying still
    await t.sail(400, 0)
    await t.sail(600, 0.8 * KNOT) // drifting
    expect(t.sk.course.activated).toEqual([])
    t.store.state.destination = null
    await t.sail(200, 2) // left without one
    t.store.state.destination = bound()
    await t.sail(600, 2)
    expect(t.sk.course.activated).toEqual([])
  })

  it('not over any other course, the plotter\'s or a point set on board', async () => {
    for (const prepare of [
      (t: ReturnType<typeof setup>) => t.see({ [PLOTTER]: { latitude: 55, longitude: 11 } }),
      (t: ReturnType<typeof setup>) => (t.sk.course.info = { activeRoute: null, nextPoint: { position: { latitude: 55, longitude: 11 } } }),
    ]) {
      const t = setup()
      t.store.state.destination = bound()
      await t.sail(400, 0)
      await t.sail(110, 2)
      prepare(t)
      await t.sail(15, 2)
      await t.sail(300, 2)
      expect(t.sk.course.activated).toEqual([])
    }
  })
})

describe('arriving', () => {
  it('ends the route when the boat has sailed it and lies still at its end', async () => {
    const t = setup()
    await t.course.start(R1, false, 0, false)
    await t.sail(400, 0) // sent while still moored: stays
    await t.sail(200, 3)
    t.sk.course.info.activeRoute.pointIndex = 2
    await t.sail(400, 0, 54.1) // a stop on the way
    expect(t.sk.course.cleared).toBe(0)
    await t.sail(200, 3, 54.15)
    await t.sail(400, 0, 54.199)
    expect(t.sk.course.cleared).toBe(1)
  })
})

describe('reporting', () => {
  it('at the start, on changes, and once a minute while a course is active', async () => {
    const t = setup()
    await t.sail(120, 0)
    expect(t.sent).toEqual([{ control: true, pilotInTrackMode: false, pilotModeUnknown: false, course: null, command: null }])
    t.see({ [PLOTTER]: { latitude: 55, longitude: 11 } })
    await t.sail(5, 0)
    expect(t.sent.at(-1)!.course).toMatchObject({ source: 'plotter', position: { latitude: 55, longitude: 11 } })
    const before = t.sent.length
    for (let i = 0; i < 30; i++) {
      t.see({ [PLOTTER]: { latitude: 55, longitude: 11 } })
      await t.sail(5, 0)
    }
    expect(t.sent.length - before).toBe(2)
  })

  it('a report that did not arrive is sent later, not every second', async () => {
    const t = setup()
    t.setOnline(false)
    await t.sail(60, 0)
    t.setOnline(true)
    await t.sail(20, 0)
    expect(t.sent).toHaveLength(1)
  })

  it('a course the plotter set in Signal K is the plotter\'s', async () => {
    const t = setup()
    const p = { latitude: 55, longitude: 11 }
    t.sk.course.info = { activeRoute: null, nextPoint: { type: 'Location', position: p } }
    t.see({ [PLOTTER]: p })
    await t.course.tick()
    expect(t.course.current().course).toMatchObject({ source: 'plotter', routeId: null })
  })
})

describe('a route being followed', () => {
  it('keeps its line until the course ends', async () => {
    const t = setup()
    await t.course.start(R1, false, 0, false)
    t.store.state.routes[R1] = route(R1, { hash: 'new', coordinates: [[10, 54], [11, 55]] })
    t.routes.announce(R1)
    expect(t.sk.messages).toEqual([])
    const lineNow = async () => ((await t.routes.methods.getResource(R1)) as any).feature.geometry.coordinates
    expect(await lineNow()).toEqual(line)
    await expect(t.routes.methods.deleteResource(R1)).rejects.toThrow(/followed/)
    delete t.store.state.routes[R1] // deleted in Tellwind: still there while followed
    expect(await lineNow()).toEqual(line)
    await t.course.stop()
    expect(t.sk.messages).toEqual([{ path: `resources.routes.${R1}`, value: null }])
    await expect(t.routes.methods.getResource(R1)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('who says what on board (as Signal K delivers it)', () => {
  const from = (t: ReturnType<typeof setup>, source: string, path: string, value: unknown) =>
    t.course.onDelta({ updates: [{ $source: source, values: [{ path, value }] }] } as never)
  const elsewhere = { latitude: 55, longitude: 11 }

  it("Signal K repeats its own course on the plotter's paths: that is no plotter", async () => {
    const t = setup()
    from(t, 'courseApi', PLOTTER, elsewhere)
    await t.course.tick()
    expect(t.course.current().course).toBeNull()
    expect(await t.course.start(R1, false, 0, false)).toBe('started')
  })

  it('a plotter is seen beside the repeated course', async () => {
    const t = setup()
    from(t, 'can0.12', PLOTTER, elsewhere)
    from(t, 'courseApi', PLOTTER, null)
    expect(await t.course.start(R1, false, 0, true)).toBe('plotter_course')
    from(t, 'can0.12', PLOTTER, null)
    expect(await t.course.start(R1, false, 0, false)).toBe('started')
  })

  it("one source's standby does not hide another's track mode", async () => {
    const t = setup()
    from(t, 'can0.204', 'steering.autopilot.state', 'route')
    from(t, 'derived', 'steering.autopilot.state', 'standby')
    expect(await t.course.start(R1, false, 0, false)).toBe('pilot_in_track_mode')
    from(t, 'can0.204', 'steering.autopilot.state', 'standby')
    expect(await t.course.start(R1, false, 0, false)).toBe('started')
  })
})

describe('the numbers to the next waypoint', () => {
  const calc = 'navigation.course.calcValues'

  it("the distance is the plugin's own; Signal K's time counts once it belongs to this waypoint, and is sent then", async () => {
    const t = setup()
    await t.course.start(R1, false, 0, false) // the first waypoint, 111 m ahead
    t.see({ [`${calc}.distance`]: 5000, [`${calc}.timeToGo`]: 1700 }) // of the waypoint before
    await t.course.tick()
    expect(t.sent.at(-1)!.course!.distance).toBeCloseTo(111, 0)
    expect(t.sent.at(-1)!.course!.timeToGo).toBeNull()
    const before = t.sent.length
    t.see({ [`${calc}.distance`]: 112, [`${calc}.timeToGo`]: 40 })
    t.pass(5)
    await t.course.tick()
    expect(t.sent).toHaveLength(before)
    t.pass(11)
    await t.course.tick()
    expect(t.sent.at(-1)!.course!.timeToGo).toBe(40)
    expect(t.sent).toHaveLength(before + 1)
  })
})

describe('on to the next waypoint', () => {
  /** Under way on R1 (north along 10° E: 54, 54.05, 54.2), steering for the second waypoint. */
  const underway = async (over: { track?: boolean } = {}) => {
    const t = setup(true, over.track)
    t.see({ 'navigation.position': { latitude: 54.02, longitude: 10 } })
    expect(await t.course.start(R1, false, null, false)).toBe('started')
    const go = async (latitude: number, longitude = 10, fixes = 4) => {
      for (let i = 0; i < fixes; i++) {
        t.pass(1)
        t.see({ 'navigation.position': { latitude: latitude + i * 1e-6, longitude } })
        await t.course.tick()
      }
    }
    const index = () => t.sk.course.info.activeRoute.pointIndex
    expect(index()).toBe(1)
    return { ...t, go, index }
  }

  it('when it is reached, and reports it', async () => {
    const t = await underway()
    await t.go(54.045)
    expect(t.index()).toBe(1)
    await t.go(54.0495)
    expect(t.index()).toBe(2)
    expect(t.sent.at(-1)!.course).toMatchObject({ pointIndex: 2 })
    await t.go(54.2) // the last one stays
    expect(t.index()).toBe(2)
  })

  it('not for a single wrong fix', async () => {
    const t = await underway()
    await t.go(54.06, 10, 1)
    await t.go(54.03)
    expect(t.index()).toBe(1)
  })

  it('stays put in Track mode without the setting, and catches up after it', async () => {
    const t = await underway()
    t.see({ 'steering.autopilot.state': 'route' })
    await t.go(54.055)
    expect(t.index()).toBe(1)
    t.see({ 'steering.autopilot.state': 'standby' })
    await t.go(54.056)
    expect(t.index()).toBe(2)
  })

  it('in Track mode with the setting', async () => {
    const t = await underway({ track: true })
    t.see({ 'steering.autopilot.state': 'route' })
    await t.go(54.055)
    expect(t.index()).toBe(2)
  })

  it("leaves courses alone that Tellwind did not start, the plotter's, and servers that move on themselves", async () => {
    const own = await underway()
    own.see({ [PLOTTER]: { latitude: 55, longitude: 11 } })
    await own.go(54.055)
    expect(own.index()).toBe(1)

    const newer = await underway()
    newer.sk.course.info.autoAdvance = 'either'
    await newer.go(54.055)
    expect(newer.index()).toBe(1)

    const board = await underway()
    await board.sk.app.activateRoute({ href: `/resources/routes/${R2}`, reverse: false, pointIndex: 1 })
    await board.go(54, 10.1)
    expect(board.index()).toBe(1)
    expect(board.store.state.following).toBeNull()
  })

  it('a plotter that still repeats the waypoint just left is no other course', async () => {
    const t = await underway()
    t.see({ [PLOTTER]: { latitude: 54.05, longitude: 10 } })
    await t.go(54.0495)
    expect(t.index()).toBe(2)
    expect(await t.course.stop()).toBe('stopped')
  })

  it('an earlier waypoint selected on board stands until the boat has been there', async () => {
    const t = await underway()
    await t.go(54.0495)
    await t.go(54.06)
    expect(t.index()).toBe(2)
    await t.sk.app.activateRoute({ href: `/resources/routes/${R1}`, reverse: false, pointIndex: 1 })
    await t.go(54.061)
    await t.go(54.055)
    expect(t.index()).toBe(1)
    await t.go(54.0503)
    expect(t.index()).toBe(2)
  })

  it('gives Signal K the arrival circle of each waypoint', async () => {
    const t = await underway()
    await t.go(54.0495)
    expect(t.sk.course.activated.map((a) => a.arrivalCircle)).toEqual([93, 93])
  })
})

it('a pilot that is off does not steer, whatever mode is selected', async () => {
  for (const state of ['standby', 'disabled', 'off']) {
    const t = setup(true, false, null)
    t.see({ 'steering.autopilot.mode': 'gps', 'steering.autopilot.state': state })
    expect(await t.course.start(R1, false, 0, false)).toBe('started')
  }
})

describe("the pilot's mode is unknown", () => {
  const says = (t: ReturnType<typeof setup>, source: string, path: string, value: unknown) =>
    t.course.onDelta({ updates: [{ $source: source, values: [{ path: `steering.autopilot.${path}`, value }] }] } as never)

  it('starts nothing and says why, until the pilot reports', async () => {
    const t = setup(true, false, null)
    await t.course.execute(command, t.at())
    expect(t.sk.course.activated).toEqual([])
    expect(t.sent.at(-1)).toMatchObject({ pilotModeUnknown: true, command: { result: 'pilot_mode_unknown' } })
    t.see({ 'steering.autopilot.state': 'standby' })
    await t.course.tick()
    expect(t.sent.at(-1)!.pilotModeUnknown).toBe(false)
    expect(await t.course.start(R1, false, 0, false)).toBe('started')
  })

  it('with the setting it starts; a pilot seen in track mode still stops it', async () => {
    const t = setup(true, false, null, true)
    expect(t.course.current().pilotModeUnknown).toBe(false)
    expect(await t.course.start(R1, false, 0, false)).toBe('started')
    await t.course.stop()
    t.see({ 'steering.autopilot.state': 'route' })
    expect(await t.course.start(R1, false, 0, false)).toBe('pilot_in_track_mode')
  })

  it('a word it does not know, or none any more, is unknown', async () => {
    for (const word of ['alarm', '', null]) {
      const t = setup()
      t.see({ 'steering.autopilot.state': word })
      expect(t.course.current().pilotModeUnknown).toBe(true)
    }
    const t = setup(true, false, null)
    says(t, 'pypilot', 'state', 'enabled') // pypilot: on; what it does is its mode
    expect(t.course.current().pilotModeUnknown).toBe(true)
    says(t, 'pypilot', 'mode', 'compass')
    expect(t.course.current().pilotModeUnknown).toBe(false)
    says(t, 'other', 'state', 'enabled')
    expect(t.course.current().pilotModeUnknown).toBe(true)
  })

  it('leaving waits for a pilot switched on outside the harbour', async () => {
    const t = setup(true, false, null)
    t.store.state.destination = bound()
    await t.sail(310, 0)
    await t.sail(200, 3)
    expect(t.sk.course.activated).toEqual([])
    t.see({ 'steering.autopilot.state': 'standby' })
    await t.sail(5, 3)
    expect(t.sk.course.activated).toHaveLength(1)
  })

  it('a running course stays on its waypoint, and can be stopped', async () => {
    const t = setup()
    t.see({ 'navigation.position': { latitude: 54.02, longitude: 10 } })
    await t.course.start(R1, false, null, false)
    t.see({ 'steering.autopilot.state': null })
    await t.sail(30, 3, 54.055)
    expect(t.sk.course.info.activeRoute.pointIndex).toBe(1)
    expect(await t.course.stop()).toBe('stopped')
  })
})
