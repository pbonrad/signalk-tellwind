/**
 * Mock Tellwind ingest server implementing openapi/ingest.yaml (schemaVersion 2),
 * with a switchable failure mode. Used by tests and by `npm run mock-server`.
 * Records are checked like a real server would (422 on a wrong shape), so plugin
 * bugs show up here; the authoritative schema test is test/contract.test.ts.
 *
 * Self-contained and limited to erasable TypeScript syntax so Node can run it
 * directly (type stripping) without a build step.
 *
 * Control endpoints (no auth):
 *   POST /__mode?mode=500     switch mode (see MODES)
 *   GET  /__records           stored records + stats
 *   POST /__reset             clear records and stats, mode back to "ok"
 */
import { createHash } from 'node:crypto'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'

export const MODES = ['ok', '401', '403', '413', '422', '429', '500', '503', 'flaky', 'drop'] as const
export type MockMode = (typeof MODES)[number]

export interface MockRecord {
  boatId: string
  ts: string
  intervalSeconds?: number
  samples?: number
  values: Record<string, unknown>
}

/** Value shape per known key in schemaVersion 2 (batteries matched by suffix). */
const CIRCULAR_KEYS = new Set([
  'navigation.headingTrue',
  'navigation.headingMagnetic',
  'navigation.courseOverGroundTrue',
  'environment.wind.angleApparent',
  'environment.wind.angleTrueWater',
  'environment.wind.directionTrue',
])
const LINEAR_KEYS = new Set([
  'navigation.speedOverGround',
  'navigation.speedThroughWater',
  'environment.depth.belowSurface',
  'environment.depth.belowTransducer',
  'environment.wind.speedApparent',
  'environment.wind.speedTrue',
  'navigation.attitude.roll',
  'navigation.attitude.pitch',
])
const BATTERY_KEY = /^electrical\.batteries\.[^.]+\.(voltage|current|capacity\.stateOfCharge)$/

type Shape = 'linear' | 'circular' | 'position'

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
const isCount = (x: unknown, min: number): boolean => Number.isInteger(x) && (x as number) >= min
const hasOnly = (o: object, keys: string[]): boolean => Object.keys(o).every((k) => keys.includes(k))

function shapeOf(v: unknown): Shape | 'invalid' {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'invalid'
  const o = v as Record<string, unknown>
  if ('avg' in o) {
    const ok =
      hasOnly(o, ['avg', 'min', 'max', 'n']) && isNum(o.avg) && isNum(o.min) && isNum(o.max) && isCount(o.n, 1) &&
      o.min <= o.avg + 1e-9 && o.avg <= o.max + 1e-9
    return ok ? 'linear' : 'invalid'
  }
  if ('mean' in o) {
    const ok =
      hasOnly(o, ['mean', 'spread', 'n']) && isNum(o.mean) && o.mean >= -3.1416 && o.mean <= 6.2832 &&
      isNum(o.spread) && o.spread >= 0 && o.spread <= 1 && isCount(o.n, 1)
    return ok ? 'circular' : 'invalid'
  }
  if ('latitude' in o) {
    const ok =
      hasOnly(o, ['latitude', 'longitude']) && isNum(o.latitude) && Math.abs(o.latitude) <= 90 &&
      isNum(o.longitude) && Math.abs(o.longitude) <= 180
    return ok ? 'position' : 'invalid'
  }
  return 'invalid'
}

function expectedShape(key: string): Shape | undefined {
  if (key === 'navigation.position') return 'position'
  if (CIRCULAR_KEYS.has(key)) return 'circular'
  if (LINEAR_KEYS.has(key) || BATTERY_KEY.test(key)) return 'linear'
  return undefined // unknown key: any valid shape is stored
}

/** Returns an error message, or null if the record is valid for schemaVersion 2. */
export function checkRecordV2(r: unknown): string | null {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return 'record must be an object'
  const rec = r as Record<string, unknown>
  if (!hasOnly(rec, ['ts', 'intervalSeconds', 'samples', 'values'])) return 'record has unknown fields'
  if (typeof rec.ts !== 'string' || Number.isNaN(Date.parse(rec.ts))) return 'ts must be a date-time'
  if (!isCount(rec.intervalSeconds, 1)) return 'intervalSeconds must be an integer >= 1'
  if (!isCount(rec.samples, 0)) return 'samples must be an integer >= 0'
  if (!rec.values || typeof rec.values !== 'object' || Array.isArray(rec.values)) return 'values must be an object'
  for (const [key, v] of Object.entries(rec.values)) {
    if (v === null) continue
    const shape = shapeOf(v)
    if (shape === 'invalid') return `${key}: invalid value ${JSON.stringify(v)}`
    const want = expectedShape(key)
    if (want && want !== shape) return `${key}: expected ${want}, got ${shape}`
  }
  return null
}

export interface MockRequestLog {
  status: number
  gzip: boolean
  authorized: boolean
  records: number
  bytes: number
}

/** The boat's routes, destination and course (contract 2.3). Change it and call `changed()` to answer waiting requests. */
export interface MockBoat {
  routes: Map<string, { name: string; provider: string | null; coordinates: number[][] }>
  deleted: Array<{ id: string; provider: string }>
  destination: { routeId: string; reverse: boolean; setAt: string; along: number | null } | null
  command: Record<string, unknown> | null
  /** Positions asked for (contract 2.4), and what arrived. */
  tracks: { requestId: string; gaps: Array<{ from: string | null; to: string }> } | null
  trackParts: Array<Record<string, any>>
  /** `features` of the last request for the plan. */
  features: string | null
  /** `only` of it: `tracks` while routes are not shared. */
  only: string | null
  /** Course reports, newest last. */
  reports: Array<Record<string, any>>
  changed(): void
}

export interface MockIngestServer {
  readonly boat: MockBoat
  url: string
  port: number
  /** Stored records, unique by boatId|ts. */
  records: Map<string, MockRecord>
  requests: MockRequestLog[]
  /** The last vessel report (`PUT /api/v1/vessel`), null before one. */
  readonly vessel: Record<string, unknown> | null
  setMode(mode: MockMode): void
  readonly mode: MockMode
  reset(): void
  close(): Promise<void>
}

export interface MockOptions {
  apiKey: string
  port?: number
  mode?: MockMode
  /** Respond 413 above this many (decompressed) bytes. */
  maxBodyBytes?: number
  retryAfterSeconds?: number
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function send(res: http.ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  const text = body === undefined ? '' : JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(text)
}

export async function startMockIngestServer(opts: MockOptions): Promise<MockIngestServer> {
  let mode: MockMode = opts.mode ?? 'ok'
  let flakyCounter = 0
  const records = new Map<string, MockRecord>()
  let vessel: Record<string, unknown> | null = null
  const requests: MockRequestLog[] = []
  const retryAfter = String(opts.retryAfterSeconds ?? 1)

  const waiting = new Set<() => void>()
  const boat: MockBoat = {
    routes: new Map(),
    deleted: [],
    destination: null,
    command: null,
    tracks: null,
    trackParts: [],
    features: null,
    only: null,
    reports: [],
    changed() {
      for (const wake of [...waiting]) wake()
    },
  }
  const hashOf = (line: number[][]) => createHash('sha256').update(JSON.stringify(line)).digest('hex').slice(0, 16)
  const planNow = () => {
    const plan = {
      routes: [...boat.routes].map(([id, r]) => ({ id, name: r.name, hash: hashOf(r.coordinates), provider: r.provider })),
      deleted: boat.deleted,
      destination: boat.destination,
      command: boat.command,
      tracks: boat.tracks,
    }
    return { rev: createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 16), ...plan }
  }

  /** /api/v1/boat/*: routes and course, as openapi/ingest.yaml says. */
  async function boatRequest(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (mode === '401' || req.headers.authorization !== `Bearer ${opts.apiKey}`) return send(res, 401, { error: 'unauthorized' })
    if (mode === '403') return send(res, 403, { error: 'forbidden' })
    if (mode === '500' || mode === '503') return send(res, Number(mode), { error: 'unavailable' })
    if (mode === 'drop') return void req.socket.destroy()
    const path = url.pathname.slice('/api/v1/boat/'.length)
    const body = req.method === 'PUT' ? (JSON.parse((await readBody(req)).toString('utf8')) as Record<string, any>) : null
    if (!(body ? body.boatId : url.searchParams.get('boatId'))) return send(res, 422, { error: 'invalid', message: 'boatId required' })
    if (path === 'plan' && req.method === 'GET') {
      const rev = url.searchParams.get('rev')
      boat.features = url.searchParams.get('features')
      boat.only = url.searchParams.get('only')
      if (planNow().rev === rev) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer)
            waiting.delete(finish)
            resolve()
          }
          const timer = setTimeout(finish, Number(url.searchParams.get('wait') ?? 0) * 1000)
          waiting.add(finish)
          res.on('close', finish)
        })
      }
      const plan = planNow()
      return plan.rev === rev ? send(res, 204) : send(res, 200, plan)
    }
    if (path === 'tracks' && req.method === 'PUT') {
      if (body!.requestId !== boat.tracks?.requestId) return send(res, 409, { error: 'conflict' })
      boat.trackParts.push(body!)
      if (body!.done) boat.tracks = null
      boat.changed()
      return send(res, 204)
    }
    if (path === 'course' && req.method === 'PUT') {
      boat.reports.push(body!)
      if (body!.command && body!.command.id === boat.command?.id) boat.command = null
      boat.changed()
      return send(res, 204)
    }
    const id = /^routes\/([0-9a-f-]{36})$/.exec(path)?.[1]
    if (!id) return send(res, 404, { error: 'not_found' })
    const route = boat.routes.get(id)
    if (req.method === 'GET') {
      if (!route) return send(res, 404, { error: 'not_found' })
      const { name, provider, coordinates } = route
      return send(res, 200, { id, name, hash: hashOf(coordinates), provider, startName: 'Start', endName: null, distance: 1000, coordinates })
    }
    if (req.method === 'DELETE') {
      boat.routes.delete(id)
      boat.deleted = boat.deleted.filter((d) => d.id !== id)
      boat.changed()
      return send(res, 204)
    }
    if (boat.deleted.some((d) => d.id === id)) return send(res, 200, { id, outcome: 'deleted' })
    const line = hashOf(body!.coordinates)
    const twin = [...boat.routes].find(([other, r]) => other !== id && hashOf(r.coordinates) === line)
    if (twin) return send(res, 200, { id: twin[0], outcome: 'unchanged' })
    boat.routes.set(id, { name: route?.name ?? 'A - B', provider: body!.provider, coordinates: body!.coordinates })
    boat.changed()
    return send(res, 200, { id, outcome: route ? 'updated' : 'added' })
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')

      if (url.pathname === '/__mode' && req.method === 'POST') {
        const m = url.searchParams.get('mode') as MockMode | null
        if (!m || !MODES.includes(m)) return send(res, 400, { error: 'bad_mode', modes: MODES })
        mode = m
        return send(res, 200, { mode })
      }
      if (url.pathname === '/__records' && req.method === 'GET') {
        return send(res, 200, { mode, count: records.size, records: [...records.values()], vessel, requests })
      }
      if (url.pathname === '/__reset' && req.method === 'POST') {
        api.reset()
        return send(res, 200, { mode })
      }
      // vessel details (contract 2.2): each report replaces the last; same key rules as ingest
      if (url.pathname === '/api/v1/vessel' && req.method === 'PUT') {
        if (mode === '401' || req.headers.authorization !== `Bearer ${opts.apiKey}`) return send(res, 401, { error: 'unauthorized' })
        if (mode === '403') return send(res, 403, { error: 'forbidden' })
        let body: unknown
        try {
          body = JSON.parse((await readBody(req)).toString('utf8'))
        } catch {
          return send(res, 400, { error: 'bad_json' })
        }
        if (!body || typeof body !== 'object' || typeof (body as { boatId?: unknown }).boatId !== 'string') {
          return send(res, 422, { error: 'invalid', message: 'boatId required' })
        }
        vessel = body as Record<string, unknown>
        return send(res, 200, { stored: Object.keys(vessel).filter((k) => k !== 'boatId') })
      }
      if (url.pathname.startsWith('/api/v1/boat/')) return await boatRequest(req, res, url)
      if (url.pathname !== '/api/v1/ingest') return send(res, 404, { error: 'not_found' })
      if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' })

      const raw = await readBody(req)
      const gzip = req.headers['content-encoding'] === 'gzip'
      const authorized = req.headers.authorization === `Bearer ${opts.apiKey}`
      const log: MockRequestLog = { status: 0, gzip, authorized, records: 0, bytes: raw.length }
      requests.push(log)
      const reply = (status: number, body?: unknown, headers?: Record<string, string>) => {
        log.status = status
        send(res, status, body, headers)
      }

      // Forced failure modes.
      if (mode === '401' || !authorized) return reply(401, { error: 'unauthorized', message: 'Invalid API key' })
      if (mode === '403') return reply(403, { error: 'forbidden', message: 'Key not allowed for this boat' })
      if (mode === '413') return reply(413, { error: 'too_large' })
      if (mode === '429') return reply(429, { error: 'rate_limited' }, { 'Retry-After': retryAfter })
      if (mode === '500') return reply(500, { error: 'internal' })
      if (mode === '503') return reply(503, { error: 'unavailable', message: 'Server is overloaded, try again later' }, { 'Retry-After': retryAfter })
      if (mode === 'flaky' && flakyCounter++ % 2 === 0) return reply(500, { error: 'flaky' })

      let json: string
      try {
        json = (gzip ? gunzipSync(raw) : raw).toString('utf8')
      } catch {
        return reply(400, { error: 'bad_gzip' })
      }
      if (opts.maxBodyBytes !== undefined && json.length > opts.maxBodyBytes) return reply(413, { error: 'too_large' })

      let body: { schemaVersion?: unknown; boatId?: unknown; records?: unknown }
      try {
        body = JSON.parse(json)
      } catch {
        return reply(400, { error: 'bad_json' })
      }
      if (mode === '422' || body.schemaVersion !== 2) {
        return reply(422, { error: 'invalid', message: `unsupported schemaVersion ${String(body.schemaVersion)}` })
      }
      if (typeof body.boatId !== 'string' || body.boatId === '' || !Array.isArray(body.records) || body.records.length === 0) {
        return reply(422, { error: 'invalid', message: 'boatId and non-empty records required' })
      }
      if (body.records.length > 1000) return reply(413, { error: 'too_large', message: 'max 1000 records' })

      // Validate the whole batch first: it is stored completely or not at all.
      for (const r of body.records as unknown[]) {
        const problem = checkRecordV2(r)
        if (problem) return reply(422, { error: 'invalid', message: problem })
      }

      let accepted = 0
      let duplicates = 0
      for (const r of body.records as MockRecord[]) {
        const key = `${body.boatId}|${r.ts}`
        if (records.has(key)) {
          duplicates++
        } else {
          records.set(key, { ...r, boatId: body.boatId })
          accepted++
        }
      }
      log.records = body.records.length

      // 'drop': store the batch but kill the connection before replying, as if the
      // reply got lost on a bad link. The client must resend; no duplicates may appear.
      if (mode === 'drop') {
        log.status = -1
        req.socket.destroy()
        return
      }
      return reply(200, { accepted, duplicates })
    } catch (err) {
      send(res, 500, { error: 'mock_crash', message: String(err) })
    }
  })

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  const api: MockIngestServer = {
    url: `http://127.0.0.1:${port}`,
    port,
    records,
    requests,
    boat,
    setMode(m: MockMode) {
      mode = m
    },
    get mode() {
      return mode
    },
    get vessel() {
      return vessel
    },
    reset() {
      records.clear()
      vessel = null
      boat.routes.clear()
      boat.deleted = []
      boat.destination = null
      boat.command = null
      boat.tracks = null
      boat.trackParts = []
      boat.reports = []
      requests.length = 0
      flakyCounter = 0
      mode = 'ok'
    },
    close() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
    },
  }
  return api
}
