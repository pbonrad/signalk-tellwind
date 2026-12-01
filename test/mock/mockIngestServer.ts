/**
 * Mock Tellwind ingest server implementing openapi/ingest.yaml, with a
 * switchable failure mode. Used by tests and by `npm run mock-server`.
 *
 * Self-contained and limited to erasable TypeScript syntax so Node can run it
 * directly (type stripping) without a build step.
 *
 * Control endpoints (no auth):
 *   POST /__mode?mode=500     switch mode (see MODES)
 *   GET  /__records           stored records + stats
 *   POST /__reset             clear records and stats, mode back to "ok"
 */
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'

export const MODES = ['ok', '401', '403', '413', '422', '429', '500', '503', 'flaky', 'drop'] as const
export type MockMode = (typeof MODES)[number]

export interface MockRecord {
  boatId: string
  ts: string
  values: Record<string, unknown>
}

export interface MockRequestLog {
  status: number
  gzip: boolean
  authorized: boolean
  records: number
  bytes: number
}

export interface MockIngestServer {
  url: string
  port: number
  /** Stored records, unique by boatId|ts. */
  records: Map<string, MockRecord>
  requests: MockRequestLog[]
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
  const requests: MockRequestLog[] = []
  const retryAfter = String(opts.retryAfterSeconds ?? 1)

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
        return send(res, 200, { mode, count: records.size, records: [...records.values()], requests })
      }
      if (url.pathname === '/__reset' && req.method === 'POST') {
        api.reset()
        return send(res, 200, { mode })
      }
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
      if (mode === '422' || body.schemaVersion !== 1) {
        return reply(422, { error: 'invalid', message: `unsupported schemaVersion ${String(body.schemaVersion)}` })
      }
      if (typeof body.boatId !== 'string' || !Array.isArray(body.records) || body.records.length === 0) {
        return reply(422, { error: 'invalid', message: 'boatId and non-empty records required' })
      }

      let accepted = 0
      let duplicates = 0
      for (const r of body.records as Array<{ ts?: unknown; values?: unknown }>) {
        if (typeof r?.ts !== 'string' || !r.values || typeof r.values !== 'object') {
          return reply(422, { error: 'invalid', message: 'record needs ts and values' })
        }
        const key = `${body.boatId}|${r.ts}`
        if (records.has(key)) {
          duplicates++
        } else {
          records.set(key, { boatId: body.boatId, ts: r.ts, values: r.values as Record<string, unknown> })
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
    setMode(m: MockMode) {
      mode = m
    },
    get mode() {
      return mode
    },
    reset() {
      records.clear()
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
