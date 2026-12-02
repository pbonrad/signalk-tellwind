import * as fs from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileQueue } from '../src/queue'
import type { SampleRecord } from '../src/sampler'
import { backoffDelay, parseRetryAfter, redactUrl, Uploader, type UploaderOptions } from '../src/uploader'
import { type MockIngestServer, startMockIngestServer } from './mock/mockIngestServer'

// The plugin still sends v1 snapshots until the aggregating sampler is wired in (Phase 3).
const V1_STOPGAP = { schemaVersions: [1] }

const API_KEY = 'tw_secret_key_DO_NOT_LOG'
const BOAT = 'urn:mrn:signalk:uuid:c0d79334-4e25-4245-8892-54e8ccc8021d'
const T0 = Date.UTC(2026, 11, 1, 10, 0)

let dir: string
let mock: MockIngestServer
let queue: FileQueue
let logs: string[]

function rec(i: number): SampleRecord {
  return { ts: new Date(T0 + i * 300_000).toISOString(), values: { 'navigation.speedOverGround': i, x: null } }
}

async function fill(n: number) {
  for (let i = 0; i < n; i++) await queue.enqueue(rec(i))
}

function uploader(over: Partial<UploaderOptions> = {}) {
  let now = T0 + 10 * 3_600_000
  const u = new Uploader({
    serverUrl: mock.url,
    apiKey: API_KEY,
    boatId: BOAT,
    schemaVersion: 1,
    batchSize: 100,
    gzip: true,
    queue,
    userAgent: 'signalk-tellwind/test',
    now: () => now,
    random: () => 1, // no jitter: delay = full exponential value
    log: (m) => logs.push(m),
    ...over,
  })
  return { u, advance: (ms: number) => (now += ms), now: () => now }
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-up-'))
  queue = new FileQueue(dir, { maxRecords: 1000 })
  await queue.init()
  mock = await startMockIngestServer({ ...V1_STOPGAP, apiKey: API_KEY })
  logs = []
})

afterEach(async () => {
  await mock.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Nothing secret may ever appear in logs or state. */
function expectNoKeyLeak(u: Uploader) {
  expect(logs.join('\n')).not.toContain(API_KEY)
  expect(JSON.stringify(u.state)).not.toContain(API_KEY)
}

describe('Uploader — success path', () => {
  it('uploads all records in batches and deletes them after 2xx', async () => {
    await fill(5)
    const { u } = uploader({ batchSize: 2 })
    await u.drain()
    expect(await queue.count()).toBe(0)
    expect(mock.records.size).toBe(5)
    expect(mock.requests.map((r) => r.records)).toEqual([2, 2, 1])
    expect(mock.requests.every((r) => r.gzip && r.authorized)).toBe(true)
    expect(u.state).toMatchObject({ accepted: 5, duplicates: 0, consecutiveFailures: 0, lastError: null })
    expect(u.state.lastSuccessAt).not.toBeNull()
    expectNoKeyLeak(u)
  })

  it('sends the documented payload and headers', async () => {
    let captured: { headers: http.IncomingHttpHeaders; body: unknown; url?: string } | undefined
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        captured = { headers: req.headers, url: req.url, body: JSON.parse(gunzipSync(Buffer.concat(chunks)).toString()) }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"accepted":1,"duplicates":0}')
      })
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`
    await fill(1)
    const { u, now } = uploader({ serverUrl: url })
    await u.drain()
    srv.close()

    expect(captured?.url).toBe('/api/v1/ingest')
    expect(captured?.headers.authorization).toBe(`Bearer ${API_KEY}`)
    expect(captured?.headers['content-type']).toBe('application/json')
    expect(captured?.headers['content-encoding']).toBe('gzip')
    expect(captured?.headers['user-agent']).toBe('signalk-tellwind/test')
    expect(captured?.body).toEqual({
      schemaVersion: 1,
      boatId: BOAT,
      sentAt: new Date(now()).toISOString(),
      records: [rec(0)],
    })
  })

  it('can send uncompressed', async () => {
    await fill(1)
    const { u } = uploader({ gzip: false })
    await u.drain()
    expect(mock.requests[0]).toMatchObject({ gzip: false, status: 200 })
  })

  it('does nothing on an empty queue', async () => {
    const { u } = uploader()
    await u.drain()
    expect(mock.requests).toHaveLength(0)
  })
})

describe('Uploader — idempotency', () => {
  it('a lost reply leads to a resend without duplicates on the server', async () => {
    await fill(3)
    mock.setMode('drop') // server stores, but the reply never arrives
    const { u, advance } = uploader()
    await u.drain()
    expect(await queue.count()).toBe(3) // not acked: no 2xx seen
    expect(mock.records.size).toBe(3)

    mock.setMode('ok')
    advance(60 * 60_000)
    await u.drain()
    expect(await queue.count()).toBe(0)
    expect(mock.records.size).toBe(3) // still 3: resend created no duplicates
    expect(u.state).toMatchObject({ accepted: 0, duplicates: 3 })
  })
})

describe('Uploader — retry and backoff', () => {
  it('500: keeps records, backs off exponentially up to 30 min', async () => {
    await fill(2)
    mock.setMode('500')
    const { u, advance, now } = uploader()
    const delays: number[] = []
    for (let i = 0; i < 8; i++) {
      await u.drain()
      delays.push((u.state.nextAttemptAt as number) - now())
      advance(delays[i] as number)
    }
    expect(delays).toEqual([30, 60, 120, 240, 480, 960, 1800, 1800].map((s) => s * 1000))
    expect(await queue.count()).toBe(2)
    expect(u.state.lastError).toMatch(/HTTP 500/)
    expectNoKeyLeak(u)
  })

  it('kick() respects the backoff window', async () => {
    await fill(1)
    mock.setMode('500')
    const { u, advance } = uploader()
    u.kick()
    await u.idle()
    expect(mock.requests).toHaveLength(1)
    u.kick() // still inside the 30 s window
    await u.idle()
    expect(mock.requests).toHaveLength(1)
    advance(30_000)
    u.kick()
    await u.idle()
    expect(mock.requests).toHaveLength(2)
    await u.stop()
  })

  it('network errors (offline) cap the backoff at 5 min', async () => {
    await fill(1)
    await mock.close() // nothing listening
    const { u, advance, now } = uploader()
    let last = 0
    for (let i = 0; i < 6; i++) {
      await u.drain()
      last = (u.state.nextAttemptAt as number) - now()
      advance(last)
    }
    expect(last).toBe(5 * 60_000)
    expect(u.state.lastError).toMatch(/network error/)
    expect(await queue.count()).toBe(1)
    mock = await startMockIngestServer({ ...V1_STOPGAP, apiKey: API_KEY }) // for afterEach
  })

  it('honours Retry-After when longer than the backoff', async () => {
    await mock.close()
    mock = await startMockIngestServer({ ...V1_STOPGAP, apiKey: API_KEY, mode: '503', retryAfterSeconds: 600 })
    await fill(1)
    const { u, now } = uploader()
    await u.drain()
    expect((u.state.nextAttemptAt as number) - now()).toBe(600_000)
  })

  it('applies jitter within [d/2, d]', () => {
    expect(backoffDelay(1, 30_000, 1_800_000, () => 0)).toBe(15_000)
    expect(backoffDelay(1, 30_000, 1_800_000, () => 1)).toBe(30_000)
    expect(backoffDelay(3, 30_000, 1_800_000, () => 0.5)).toBe(90_000)
    expect(backoffDelay(20, 30_000, 1_800_000, () => 1)).toBe(1_800_000)
  })

  it('the backoff timer retries even if it fires before nextAttemptAt (regression)', async () => {
    await fill(1)
    mock.setMode('500')
    // Frozen wall clock: when the timer fires, now() < nextAttemptAt, exactly like a
    // timer that fires a little early.
    const { u } = uploader({ baseBackoffMs: 20 })
    u.kick()
    await u.idle()
    mock.setMode('ok')
    await new Promise((r) => setTimeout(r, 150))
    await u.idle()
    await u.stop()
    expect(await queue.count()).toBe(0)
  })

  it('retries by itself on a timer and recovers from a flaky server', async () => {
    await fill(4)
    mock.setMode('flaky') // every other request fails
    const { u } = uploader({ batchSize: 1, baseBackoffMs: 10, now: Date.now })
    u.kick()
    const deadline = Date.now() + 5000
    while ((await queue.count()) > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    await u.stop()
    expect(await queue.count()).toBe(0)
    expect(mock.records.size).toBe(4)
  })
})

describe('Uploader — 401/403', () => {
  for (const mode of ['401', '403'] as const) {
    it(`${mode}: stops uploading, keeps records, reports a clear error`, async () => {
      await fill(2)
      mock.setMode(mode)
      const { u, advance } = uploader()
      u.kick()
      await u.idle()
      expect(u.state.authFailed).toBe(true)
      expect(u.state.lastError).toBe(`Server rejected API key (${mode})`)
      expect(u.state.nextAttemptAt).toBeNull()

      mock.setMode('ok')
      advance(24 * 3_600_000)
      u.kick()
      await u.idle()
      expect(mock.requests).toHaveLength(1) // never retried
      expect(await queue.count()).toBe(2)
      expectNoKeyLeak(u)
    })
  }

  it('a wrong key gets 401 from the server', async () => {
    await fill(1)
    const { u } = uploader({ apiKey: 'wrong' })
    await u.drain()
    expect(u.state.authFailed).toBe(true)
    expect(mock.requests[0]?.authorized).toBe(false)
  })
})

describe('Uploader — 413 and 400/422', () => {
  it('413: halves the batch size until it fits', async () => {
    await mock.close()
    // Limit = exact size of a 3-record payload: 8 and 4 are refused, 2 fit.
    const threeRecords = JSON.stringify({
      schemaVersion: 1,
      boatId: BOAT,
      sentAt: new Date(T0).toISOString(),
      records: [rec(0), rec(1), rec(2)],
    }).length
    mock = await startMockIngestServer({ ...V1_STOPGAP, apiKey: API_KEY, maxBodyBytes: threeRecords })
    await fill(8)
    const { u } = uploader({ batchSize: 8 })
    await u.drain()
    expect(await queue.count()).toBe(0)
    expect(mock.records.size).toBe(8)
    expect(u.state.batchSize).toBe(2)
    expect(mock.requests.filter((r) => r.status === 413).length).toBe(2) // 8 → 4 → 2
  })

  it('413 on a single record moves it to rejected/ and continues', async () => {
    await mock.close()
    mock = await startMockIngestServer({ ...V1_STOPGAP, apiKey: API_KEY, maxBodyBytes: 10 })
    await fill(2)
    const { u } = uploader({ batchSize: 1 })
    await u.drain()
    expect(await queue.count()).toBe(0)
    expect(await queue.rejectedCount()).toBe(2)
    expect(u.state.rejected).toBe(2)
  })

  it('422: retries 3 times, then moves the batch to rejected/ and goes on', async () => {
    await fill(3)
    mock.setMode('422')
    const { u, advance } = uploader({ batchSize: 2 })
    await u.drain()
    advance(3_600_000)
    await u.drain()
    expect(await queue.rejectedCount()).toBe(0)
    advance(3_600_000)
    // Third refusal of the same batch → rejected; it then continues with the next
    // batch, which is refused for the first time and backs off.
    await u.drain()
    expect(await queue.rejectedCount()).toBe(2)
    expect(await queue.count()).toBe(1)
    expect(u.state.rejected).toBe(2)
    expect(u.state.lastError).toMatch(/refused/)

    mock.setMode('ok')
    advance(3_600_000)
    await u.drain()
    expect(await queue.count()).toBe(0)
    expect(mock.records.size).toBe(1)
  })
})

describe('Uploader — stop and timeout', () => {
  let hang: http.Server
  let hangUrl: string
  beforeEach(async () => {
    hang = http.createServer(() => {}) // never responds
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r))
    hangUrl = `http://127.0.0.1:${(hang.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    hang.closeAllConnections()
    await new Promise((r) => hang.close(r))
  })

  it('stop() aborts an in-flight request and leaves records queued', async () => {
    await fill(1)
    const { u } = uploader({ serverUrl: hangUrl })
    u.kick()
    await new Promise((r) => setTimeout(r, 50))
    const t = Date.now()
    await u.stop()
    expect(Date.now() - t).toBeLessThan(1000)
    expect(await queue.count()).toBe(1)
    expect(u.state.nextAttemptAt).toBeNull()
    u.kick() // no-op after stop
    expect(u.state.uploading).toBe(false)
  })

  it('times out a hanging request and backs off', async () => {
    await fill(1)
    const { u } = uploader({ serverUrl: hangUrl, timeoutMs: 50 })
    await u.drain()
    expect(u.state.lastError).toMatch(/timed out/)
    expect(u.state.nextAttemptAt).not.toBeNull()
    await u.stop()
  })
})

describe('helpers', () => {
  it('redactUrl strips credentials and query', () => {
    expect(redactUrl('https://user:pw@tellwind.example.com/api/v1/ingest?key=abc')).toBe(
      'https://tellwind.example.com/api/v1/ingest',
    )
    expect(redactUrl('nope')).toBe('<invalid url>')
  })

  it('parseRetryAfter handles seconds and HTTP dates', () => {
    const now = Date.UTC(2026, 11, 1, 10, 0, 0)
    expect(parseRetryAfter('120', now)).toBe(120_000)
    expect(parseRetryAfter('Tue, 01 Dec 2026 10:01:00 GMT', now)).toBe(60_000)
    expect(parseRetryAfter('Tue, 01 Dec 2026 09:00:00 GMT', now)).toBe(0)
    expect(parseRetryAfter(null, now)).toBeNull()
    expect(parseRetryAfter('soon', now)).toBeNull()
  })
})
