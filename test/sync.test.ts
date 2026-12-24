import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPlugin } from '../src/plugin'
import { validator } from './helpers/contract'
import { createFakeSignalK } from './helpers/fakeSignalK'
import { type MockIngestServer, startMockIngestServer } from './mock/mockIngestServer'

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const KEY = 'tw_secret'
const line = [[10, 54], [10, 54.1]]
const other = [[10, 54], [10.1, 54], [10.2, 54]]

async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 10))
  }
}
const settle = () => new Promise((r) => setTimeout(r, 150))

let server: MockIngestServer
let sk: ReturnType<typeof createFakeSignalK>
let plugin: ReturnType<typeof createPlugin>
const start = (config: object = {}) => {
  plugin = createPlugin(sk.app, { courseMs: 20, waitSeconds: 5, baseBackoffMs: 20, vesselFirstMs: 60_000 })
  plugin.start({ serverUrl: server.url, apiKey: KEY, ...config }, () => {})
}
const listed = async () => Object.keys(sk.provider ? await sk.provider.methods.listResources({}) : {})
const stored = () => {
  const file = path.join(sk.dataDir, 'routes.json')
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { routes: {}, aliases: {}, outbox: [] }
}

beforeEach(async () => {
  server = await startMockIngestServer({ apiKey: KEY })
  sk = createFakeSignalK()
})
afterEach(async () => {
  await plugin.stop()
  await server.close()
})

describe('routes', () => {
  it("Tellwind's routes appear, change and disappear in Signal K", async () => {
    server.boat.routes.set(A, { name: 'Kiel - Laboe', provider: null, coordinates: line })
    start()
    await until(async () => (await listed()).includes(A))
    const r = await sk.provider.methods.getResource(A)
    expect(r).toMatchObject({ name: 'Kiel - Laboe', feature: { geometry: { type: 'LineString', coordinates: line }, properties: { coordinatesMeta: [{ name: 'Start' }, { name: 'WP2' }] } } })
    expect(await sk.provider.methods.getResource(A, 'feature.geometry.type')).toMatchObject({ value: 'LineString' })
    server.boat.routes.set(A, { name: 'Kiel - Laboe', provider: null, coordinates: other })
    server.boat.changed()
    await until(async () => (await sk.provider.methods.getResource(A)).feature.geometry.coordinates.length === 3)
    server.boat.routes.clear()
    server.boat.changed()
    await until(async () => (await listed()).length === 0)
    await until(() => sk.messages.at(-1)?.value === null)
    expect(sk.messages.at(-1).path).toBe(`resources.routes.${A}`)
  })

  it('filters a list as Signal K asks', async () => {
    server.boat.routes.set(A, { name: 'a', provider: null, coordinates: line })
    server.boat.routes.set(B, { name: 'b', provider: null, coordinates: [[20, 40], [21, 40]] })
    start()
    await until(async () => (await listed()).length === 2)
    const { listResources } = sk.provider.methods
    expect(Object.keys(await listResources({ bbox: [9, 53, 11, 55] }))).toEqual([A])
    expect(Object.keys(await listResources({ position: [20, 40.1], distance: 20_000 }))).toEqual([B])
    expect(Object.keys(await listResources({ limit: 1 }))).toHaveLength(1)
  })

  it('routes of another provider go to Tellwind: those there at the start, new, changed and deleted ones', async () => {
    sk.others[A] = { feature: { geometry: { type: 'LineString', coordinates: line } } }
    start()
    await until(() => server.boat.routes.has(A))
    expect(server.boat.routes.get(A)).toMatchObject({ provider: 'resources-provider' })
    expect(await listed()).toEqual([]) // not offered a second time by us
    sk.save(B, other)
    await until(() => server.boat.routes.has(B))
    await until(() => !!stored().routes[B])
    sk.save(B, [...other, [10.3, 54]])
    await until(() => server.boat.routes.get(B)!.coordinates.length === 4)
    await until(() => stored().routes[B]?.coordinates.length === 4)
    delete sk.others[B]
    sk.deliver([{ path: `resources.routes.${B}`, value: null }], 'resources-provider')
    await until(() => !server.boat.routes.has(B))
    expect(server.boat.routes.has(A)).toBe(true)
  })

  it('a route missing from the list of the other provider is not deleted', async () => {
    server.boat.routes.set(A, { name: 'a', provider: 'resources-provider', coordinates: line })
    start()
    await until(() => server.boat.reports.length > 0)
    await settle()
    expect(server.boat.routes.has(A)).toBe(true)
  })

  it('a route deleted in Tellwind is deleted in the other provider and confirmed', async () => {
    sk.others[A] = { feature: { geometry: { type: 'LineString', coordinates: line } } }
    server.boat.deleted = [{ id: A, provider: 'resources-provider' }]
    start()
    await until(() => server.boat.deleted.length === 0)
    expect(sk.others).toEqual({})
    expect(server.boat.routes.size).toBe(0)
  })

  it('saved, edited and deleted through the plugin (Tellwind as provider)', async () => {
    start()
    await until(() => !!sk.provider)
    const { setResource, deleteResource } = sk.provider.methods
    const resource = (coordinates: number[][]) => ({ name: 'x', feature: { type: 'Feature', geometry: { type: 'LineString', coordinates } } })
    await setResource(A, resource(line))
    expect(await listed()).toEqual([A])
    await until(() => server.boat.routes.get(A)?.provider === null)
    await expect(setResource(A, { name: 'no line' })).rejects.toThrow()
    await deleteResource(A)
    await until(() => !server.boat.routes.has(A))
    await expect(deleteResource(A)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('an answer already on its way does not bring a route back that was just deleted on board, nor drop a new one', async () => {
    server.boat.routes.set(A, { name: 'a', provider: null, coordinates: line })
    // once armed, the next plan answer is held back until the changes on board are with the server
    const real = globalThis.fetch
    let release!: () => void
    let armed = false
    let held = false
    const gate = new Promise<void>((resolve) => (release = resolve))
    globalThis.fetch = (async (input: string, init: RequestInit) => {
      const res = await real(input, init)
      if (armed && !held && String(input).includes('/plan') && res.status === 200) {
        held = true
        await gate
      }
      return res
    }) as typeof fetch
    try {
      start() // after replacing fetch: the poll that is waiting must go through it
      await until(() => !!stored().routes[A])
      const { setResource, deleteResource } = sk.provider.methods
      armed = true
      server.boat.routes.set('33333333-3333-4333-8333-333333333333', { name: 'c', provider: null, coordinates: line })
      server.boat.changed()
      await until(() => held)
      await deleteResource(A)
      await setResource(B, { name: 'new', feature: { type: 'Feature', geometry: { type: 'LineString', coordinates: other } } } as never)
      await until(() => !server.boat.routes.has(A) && server.boat.routes.has(B) && stored().outbox.length === 0)
      const before = sk.messages.length
      release()
      await until(async () => (await listed()).some((id) => id.startsWith('3333')))
      await settle()
      expect((await listed()).sort()).toEqual(['33333333-3333-4333-8333-333333333333', B].sort())
      const said = sk.messages.slice(before)
      expect(said.filter((m) => m.path.endsWith(A) && m.value !== null)).toEqual([])
      expect(said.filter((m) => m.path.endsWith(B) && m.value === null)).toEqual([])
    } finally {
      globalThis.fetch = real
    }
  })

  it('without internet: known routes stay, changes wait on disk and are sent after a restart', async () => {
    server.boat.routes.set(A, { name: 'a', provider: null, coordinates: line })
    start()
    await until(() => !!stored().routes[A])
    server.setMode('drop')
    server.boat.changed()
    sk.save(B, other)
    await until(() => stored().outbox.length === 1)
    await plugin.stop()
    start()
    await until(async () => (await listed()).includes(A))
    await settle()
    expect(server.boat.routes.has(B)).toBe(false)
    server.setMode('ok')
    await until(() => server.boat.routes.has(B))
    await until(() => stored().outbox.length === 0)
  })

  it('the same line under another id is stored once', async () => {
    server.boat.routes.set(A, { name: 'a', provider: 'x', coordinates: line })
    start()
    await until(() => server.boat.reports.length > 0)
    sk.save(B, line)
    await until(() => stored().aliases[B] === A)
    expect(server.boat.routes.size).toBe(1)
  })
})

describe('the course', () => {
  it('a command from Tellwind starts it at once; the answer clears the command', async () => {
    server.boat.routes.set(A, { name: 'a', provider: null, coordinates: line })
    start({ courseControl: true })
    await until(async () => (await listed()).includes(A))
    sk.emit([{ path: 'navigation.position', value: { latitude: 54.001, longitude: 10 } }, { path: 'steering.autopilot.state', value: 'standby' }])
    server.boat.command = { id: 'c1', action: 'start', routeId: A, reverse: false, along: 0, replace: false, expiresInSeconds: 100 }
    server.boat.changed()
    await until(() => sk.course.activated.length === 1)
    await until(() => server.boat.reports.some((r) => r.command?.result === 'started'))
    expect(server.boat.command).toBeNull()
    expect(server.boat.reports.at(-1)!.course).toMatchObject({ routeId: A, pointIndex: 1, pointTotal: 2 })
    for (const r of server.boat.reports) expect(validator('BoatCourseReport')(r)).toBeNull()
  })
})

describe('older parties', () => {
  it('sharing switched off, or Signal K without these APIs: only logging', async () => {
    start({ shareRoutes: false, courseControl: true })
    await settle()
    expect(sk.provider).toBeNull()
    expect(sk.lastStatus()).toMatch(/cannot start a course/)
    await plugin.stop()
    ;(sk.app as any).activateRoute = undefined
    start()
    await settle()
    expect(sk.provider).toBeNull()
  })

  it('a refused key ends it, without the key in any log', async () => {
    server.setMode('401')
    start()
    await until(() => sk.logs.some((l) => /routes and course: the server refuses/.test(l)))
    expect(sk.logs.join()).not.toContain(KEY)
  })

  it('a Signal K that moves routes on itself locks the setting for it, without a restart', async () => {
    const ui = () => (plugin.uiSchema as () => Record<string, unknown>)().advanceWaypoints
    const text = () => (plugin.schema as () => any)().properties.advanceWaypoints.description
    sk.course.info.autoAdvance = 'either'
    start()
    await until(() => ui() !== undefined)
    expect(ui()).toEqual({ 'ui:disabled': true })
    expect(text()).toMatch(/^Not needed/)
    sk.course.info.autoAdvance = 'off'
    await until(() => ui() === undefined)
    expect(text()).not.toMatch(/^Not needed/)
  })

  it('an older server (404) ends it', async () => {
    const real = globalThis.fetch
    let asked = 0
    globalThis.fetch = (async (input: string, init: RequestInit) => {
      if (!String(input).includes('/boat/')) return real(input, init)
      if (String(input).includes('/plan')) asked++
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
    }) as typeof fetch
    try {
      start()
      await until(() => sk.logs.some((l) => /older than Tellwind 0.26/.test(l)))
      await settle()
      expect(asked).toBe(1)
    } finally {
      globalThis.fetch = real
    }
  })
})
