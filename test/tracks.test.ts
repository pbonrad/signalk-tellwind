import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPlugin } from '../src/plugin'
import { pointsOf } from '../src/tracks'
import { validator } from './helpers/contract'
import { createFakeSignalK } from './helpers/fakeSignalK'
import { type MockIngestServer, startMockIngestServer } from './mock/mockIngestServer'

const R1 = '11111111-1111-4111-8111-111111111111'
const R2 = '22222222-2222-4222-8222-222222222222'
const KEY = 'tw_secret'
const DAY = 86_400_000
const T0 = Date.parse('2026-05-01T08:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()

async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 10))
  }
}

let server: MockIngestServer
let sk: ReturnType<typeof createFakeSignalK>
let plugin: ReturnType<typeof createPlugin>
let recorded: Array<[number, number, number]>
let asked: Array<{ from: number; to: number; geometry: boolean }>
let read: (q: any) => Promise<any>

const start = (config: object = {}) => {
  plugin = createPlugin(sk.app, { courseMs: 20, waitSeconds: 5, baseBackoffMs: 20, vesselFirstMs: 60_000 })
  plugin.start({ serverUrl: server.url, apiKey: KEY, ...config }, () => {})
}
const ask = (requestId: string, gaps: Array<[number | null, number]>) => {
  server.boat.tracks = { requestId, gaps: gaps.map(([from, to]) => ({ from: from === null ? null : iso(from), to: iso(to) })) }
  server.boat.changed()
}
const done = () => until(() => server.boat.trackParts.at(-1)?.done === true)
const sent = () => server.boat.trackParts.flatMap((p) => p.points)

/** Like @signalk/tracks-plugin: one feature for the own vessel, whatever was recorded in the window. */
const answer = async (q: any) => {
  const from = q.from.epochMilliseconds
  const to = q.to.epochMilliseconds
  asked.push({ from, to, geometry: q.geometry !== false })
  const points = recorded.filter(([ts]) => ts >= from && ts < to)
  if (!points.length) return { type: 'FeatureCollection', features: [] }
  return {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      geometry: q.geometry === false ? null : { type: 'MultiLineString', coordinates: [points.map(([, lon, lat]) => [lon, lat])] },
      properties: { isSelf: true, from: iso(points[0]![0]), pointCount: points.length, ...(q.times ? { coordTimes: [points.map(([ts]) => iso(ts))] } : {}) },
    }],
  }
}

beforeEach(async () => {
  server = await startMockIngestServer({ apiKey: KEY })
  sk = createFakeSignalK()
  recorded = []
  asked = []
  read = answer
  ;(sk.app as any).getTrackApi = async () => ({ getTracks: (q: any) => read(q), getTrackContexts: async () => [] })
})
afterEach(async () => {
  await plugin.stop()
  await server.close()
})

describe('tracks recorded by Signal K', () => {
  it('says it can, and sends nothing without being asked', async () => {
    recorded = [[T0, 10, 54]]
    start()
    await until(() => server.boat.features === 'tracks')
    await new Promise((r) => setTimeout(r, 100))
    expect(asked).toEqual([])
    expect(server.boat.trackParts).toEqual([])
  })

  it('sends the positions inside the gaps only, valid against the contract', async () => {
    recorded = [0, 1, 2, 3, 4, 5].map((h) => [T0 + h * 3_600_000, 10 + h / 10, 54])
    start()
    ask(R1, [[null, T0 + 1.5 * 3_600_000], [T0 + 3.5 * 3_600_000, T0 + 4.5 * 3_600_000]])
    await done()
    expect(sent()).toEqual([recorded[0], recorded[1], recorded[4]])
    const validate = validator('BoatTracksRequest')
    for (const p of server.boat.trackParts) expect(validate(p)).toBeNull()
    expect(asked[0]).toMatchObject({ geometry: false }) // when does the recording begin
    expect(asked[1]!.from).toBe(T0)
  })

  it('reads long times in windows and sends many points in parts', async () => {
    recorded = Array.from({ length: 12_000 }, (_, i) => [T0 + i * 600_000, 10, 54])
    start()
    ask(R1, [[T0, T0 + 100 * DAY]])
    await done()
    expect(asked).toHaveLength(4)
    expect(Math.max(...asked.map((a) => a.to - a.from))).toBeLessThanOrEqual(30 * DAY)
    expect(server.boat.trackParts.map((p) => p.points.length)).toEqual([5000, 5000, 2000])
    expect(sent()).toEqual(recorded)
  })

  it('goes on from the last part that arrived after a failure', async () => {
    recorded = Array.from({ length: 6000 }, (_, i) => [T0 + i * 60_000, 10, 54])
    const real = globalThis.fetch
    let parts = 0
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (String(url).endsWith('/boat/tracks') && ++parts === 2) throw new Error('offline')
      return real(url, init)
    }) as typeof fetch
    try {
      start()
      ask(R1, [[T0, T0 + 10 * DAY]])
      await done()
    } finally {
      globalThis.fetch = real
    }
    expect(server.boat.trackParts[0]!.points).toHaveLength(5000)
    expect(server.boat.trackParts[1]!.points.length).toBeLessThanOrEqual(1001)
    expect(new Set(sent().map((p) => p[0])).size).toBe(6000)
  })

  it('says why there is nothing: no provider, no Track API, reading failed', async () => {
    ;(sk.app as any).getTrackApi = async () => {
      throw new Error('No track api provider configured')
    }
    start()
    ask(R1, [[null, T0]])
    await done()
    expect(server.boat.trackParts.at(-1)).toMatchObject({ points: [], problem: 'no_provider' })
    ;(sk.app as any).getTrackApi = async () => ({ getTracks: async () => Promise.reject(new Error('database is locked')) })
    ask(R2, [[null, T0]])
    await until(() => server.boat.trackParts.length === 2)
    expect(server.boat.trackParts.at(-1)).toMatchObject({ requestId: R2, done: true, problem: 'failed' })
    ;(sk.app as any).getTrackApi = undefined
    ask(R1, [[null, T0]])
    await until(() => server.boat.trackParts.length === 3)
    expect(server.boat.trackParts.at(-1)).toMatchObject({ problem: 'unsupported' })
  })

  it('needs no setting: also while routes are not shared, and then touches no route', async () => {
    recorded = [[T0, 10, 54]]
    sk.others[R2] = { feature: { geometry: { type: 'LineString', coordinates: [[10, 54], [11, 54]] } } }
    server.boat.deleted = [{ id: R2, provider: 'resources-provider' }]
    start({ shareRoutes: false })
    await until(() => server.boat.only === 'tracks')
    ask(R1, [[T0 - DAY, T0 + DAY]])
    await done()
    expect(sent()).toEqual([[T0, 10, 54]])
    expect(sk.provider).toBeNull()
    expect(Object.keys(sk.others)).toEqual([R2])
    expect(server.boat.routes.size).toBe(0)
    expect(server.boat.reports).toEqual([])
  })

  it('a server without this ends it after one question', async () => {
    const real = globalThis.fetch
    let asked = 0
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (!String(url).includes('/boat/plan')) return real(url, init)
      asked++
      return Response.json({ rev: '1', routes: [], deleted: [], destination: null, command: null }) // Tellwind 0.28
    }) as typeof fetch
    try {
      start({ shareRoutes: false })
      await until(() => sk.logs.some((l) => /older than Tellwind 0.29/.test(l)))
      await new Promise((r) => setTimeout(r, 100))
      expect(asked).toBe(1)
    } finally {
      globalThis.fetch = real
    }
  })

  it('nothing recorded: answered at once', async () => {
    start()
    ask(R1, [[null, T0]])
    await done()
    expect(server.boat.trackParts).toMatchObject([{ points: [], done: true, problem: null }])
  })

  it('a provider that hangs holds up neither routes nor stopping, and a newer request replaces it', async () => {
    recorded = [[T0, 10, 54]]
    read = () => new Promise(() => {})
    start()
    ask(R1, [[T0 - DAY, T0 + DAY]])
    await until(() => sk.provider !== null && server.boat.features !== null)
    server.boat.routes.set(R1, { name: 'a', provider: null, coordinates: [[10, 54], [11, 54]] })
    server.boat.changed()
    await until(async () => R1 in (await sk.provider.methods.listResources({})))
    read = answer
    ask(R2, [[T0 - DAY, T0 + DAY]])
    await done()
    expect(server.boat.trackParts.at(-1)).toMatchObject({ requestId: R2, points: [[T0, 10, 54]] })
    read = () => new Promise(() => {})
    ask(R1, [[T0 - DAY, T0 + DAY]])
    await new Promise((r) => setTimeout(r, 50))
  })

  it('leaves out other vessels and tracks without times', () => {
    const line = { type: 'MultiLineString' as const, coordinates: [[[10, 54], [11, 54]] as Array<[number, number]>] }
    const coordTimes = [[iso(T0), iso(T0 + 1000)]]
    expect(pointsOf([
      { type: 'Feature', geometry: line, properties: { isSelf: false, pointCount: 2, coordTimes } },
      { type: 'Feature', geometry: line, properties: { pointCount: 2, coordTimes } },
      { type: 'Feature', geometry: line, properties: { isSelf: true, pointCount: 2 } },
    ], 0, T0 + DAY)).toEqual([])
  })
})
