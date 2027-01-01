import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULTS, parseConfig, schema } from '../src/config'
import { createPlugin } from '../src/plugin'
import { createFakeApp, type FakeApp } from './helpers/fakeApp'
import { type MockIngestServer, startMockIngestServer } from './mock/mockIngestServer'

const API_KEY = 'tw_e2e_secret_key'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}

describe('plugin metadata', () => {
  it('exposes id, name, description and schema', () => {
    const { app } = createFakeApp()
    const plugin = createPlugin(app)
    expect(plugin.id).toBe('signalk-tellwind')
    expect(plugin.name).toBe('Tellwind Logger')
    expect(plugin.description).toMatch(/Tellwind/)
    const s = typeof plugin.schema === 'function' ? plugin.schema() : plugin.schema
    expect(s).toBe(schema)
    expect(Object.keys(schema.properties)).toEqual([
      'serverUrl',
      'apiKey',
      'intervalMinutes',
      'minuteUnderWay',
      'batteryIds',
      'stalenessSeconds',
      'batchSize',
      'maxQueuedRecords',
      'gzip',
      'shareRoutes',
      'courseControl',
      'advanceWaypoints',
      'ignoreUnknownPilot',
    ])
  })

  it('reports an error and does not run without serverUrl/apiKey', async () => {
    const fake = createFakeApp()
    const plugin = createPlugin(fake.app)
    plugin.start({}, () => {})
    expect(fake.errors[0]).toMatch(/Server URL is not set/)
    expect(fake.errors[0]).toMatch(/API key is not set/)
    expect(fake.activeSubscriptions()).toBe(0)
    await plugin.stop()
  })

  it('reports an error when the vessel has no id', async () => {
    const fake = createFakeApp({ selfId: undefined })
    const plugin = createPlugin(fake.app)
    plugin.start({ serverUrl: 'https://x.test', apiKey: 'k' }, () => {})
    expect(fake.lastError()).toMatch(/vessel id not set/)
    await plugin.stop()
  })
})

describe('parseConfig', () => {
  it('applies defaults', () => {
    const { config, errors } = parseConfig({ serverUrl: 'https://x.test/', apiKey: 'k' })
    expect(errors).toEqual([])
    expect(config).toEqual({ serverUrl: 'https://x.test', apiKey: 'k', ...DEFAULTS })
  })

  it('clamps numbers and ignores junk', () => {
    const { config } = parseConfig({
      serverUrl: 'https://x.test',
      apiKey: 'k',
      intervalMinutes: 0,
      batchSize: 'abc',
      stalenessSeconds: '30',
      batteryIds: [' house ', 'house', '', 7, 'starter'],
      gzip: 'yes',
    })
    expect(config.intervalMinutes).toBe(1)
    expect(config.batchSize).toBe(DEFAULTS.batchSize)
    expect(config.stalenessSeconds).toBe(30)
    expect(config.batteryIds).toEqual(['house', 'starter'])
    expect(config.gzip).toBe(true)
  })

  it('a record per minute under way: on unless switched off, also for settings saved before there was one', () => {
    const minute = (over: object) => parseConfig({ serverUrl: 'https://x.test', apiKey: 'k', ...over }).config.minuteUnderWay
    expect(minute({ intervalMinutes: 5 })).toBe(true)
    expect(minute({ minuteUnderWay: false })).toBe(false)
  })

  it('takes over the setting for Track mode of older versions', () => {
    const advance = (over: object) => parseConfig({ serverUrl: 'https://x.test', apiKey: 'k', ...over }).config.advanceWaypoints
    expect(advance({ advanceInTrackMode: true })).toBe(true)
    expect(advance({ advanceInTrackMode: true, advanceWaypoints: false })).toBe(false)
    expect(advance({ advanceInTrackMode: false })).toBe(false)
  })

  it('rejects invalid URLs and warns on http', () => {
    expect(parseConfig({ serverUrl: 'not a url', apiKey: 'k' }).errors).toContain('Server URL is not a valid URL')
    expect(parseConfig({ serverUrl: 'ftp://x.test', apiKey: 'k' }).errors[0]).toMatch(/https/)
    const http = parseConfig({ serverUrl: 'http://x.test', apiKey: 'k' })
    expect(http.errors).toEqual([])
    expect(http.warnings[0]).toMatch(/not https/)
  })

  it('never throws on garbage input', () => {
    for (const raw of [null, undefined, 42, 'str', [], { serverUrl: 5 }]) {
      expect(() => parseConfig(raw)).not.toThrow()
    }
  })
})

describe('plugin end-to-end (fake Signal K + mock server)', () => {
  let mock: MockIngestServer
  let fake: FakeApp

  beforeEach(async () => {
    mock = await startMockIngestServer({ apiKey: API_KEY })
    fake = createFakeApp()
  })
  afterEach(async () => {
    await mock.close()
    fs.rmSync(fake.dataDir, { recursive: true, force: true })
  })

  const config = (over: object = {}) => ({ serverUrl: mock.url, apiKey: API_KEY, ...over })
  const queueFiles = () => {
    const dir = path.join(fake.dataDir, 'queue')
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')) : []
  }

  function boatData() {
    fake.emit([
      { path: 'navigation.speedOverGround', value: 3.12 },
      { path: 'environment.wind.speedTrue', value: 5.9 },
      { path: 'navigation.attitude', value: { roll: 0.21, pitch: -0.02, yaw: 0 } },
      { path: 'navigation.position', value: { latitude: 54.3233, longitude: 10.1394 } },
      { path: 'electrical.batteries.house.voltage', value: 12.84 },
    ])
  }

  it("sends the vessel's MMSI, call sign and dimensions from Signal K after starting", async () => {
    const self: Record<string, unknown> = { mmsi: '211234560', design: { length: { value: { overall: 9.42 } }, draft: { value: { maximum: 1.5 } } } }
    fake = createFakeApp({ getSelfPath: (p: string) => p.split('.').reduce<any>((o, k) => o?.[k], self) })
    const plugin = createPlugin(fake.app, { intervalMs: 30, sampleMs: 5, align: false, vesselFirstMs: 5 })
    plugin.start(config(), () => {})
    await until(() => mock.vessel !== null)
    expect(mock.vessel).toEqual({ boatId: fake.app.selfId, mmsi: '211234560', length: 9.42, draft: 1.5 })
    await plugin.stop()
  })

  it('offline → backlog → online → everything uploaded, no duplicates', async () => {
    mock.setMode('503') // server unreachable / failing
    const plugin = createPlugin(fake.app, { intervalMs: 30, sampleMs: 5, align: false, baseBackoffMs: 20 })
    plugin.start(config(), () => {})
    expect(fake.activeSubscriptions()).toBe(1)
    boatData()

    await until(() => queueFiles().length >= 3)
    expect(mock.records.size).toBe(0)
    // The first upload may still be under way when the third record is queued.
    await until(() => /Upload failing: HTTP 503/.test(fake.lastStatus() ?? ''))
    expect(fake.lastStatus()).toMatch(/records waiting/)

    mock.setMode('ok')
    await until(() => queueFiles().length === 0 && mock.records.size >= 3)
    // Status refresh is async and suppressed after stop(); wait for it first.
    await until(() => /Uploaded/.test(fake.lastStatus() ?? ''))
    await plugin.stop()

    const stored = [...mock.records.values()]
    expect(new Set(stored.map((r) => r.ts)).size).toBe(stored.length)
    expect(stored[0]!.boatId).toBe('urn:mrn:signalk:uuid:00000000-0000-4000-8000-000000000000')
    // The mock already refused anything not matching the v2 contract; check the content.
    const full = stored.find((r) => (r.samples ?? 0) > 0)!
    const linear = (x: number) => ({ avg: x, min: x, max: x })
    expect(full.intervalSeconds).toBe(1) // test interval 30 ms, rounded up to the contract minimum
    expect(full.values).toMatchObject({
      'navigation.speedOverGround': linear(3.12),
      'environment.wind.speedTrue': linear(5.9),
      'navigation.attitude.roll': linear(0.21),
      'navigation.attitude.pitch': linear(-0.02),
      'navigation.position': { latitude: 54.3233, longitude: 10.1394 },
      'electrical.batteries.house.voltage': linear(12.84),
      'navigation.headingTrue': null,
    })
    expect(fake.lastStatus()).toMatch(/Uploaded/)
    expect([...fake.statuses, ...fake.errors, ...fake.logs].join('\n')).not.toContain(API_KEY)
  })

  it('stop() unsubscribes, stops timers and uploads', async () => {
    const plugin = createPlugin(fake.app, { intervalMs: 20, align: false })
    plugin.start(config(), () => {})
    await until(() => mock.records.size >= 2)
    await plugin.stop()
    expect(fake.activeSubscriptions()).toBe(0)

    const files = queueFiles().length
    const requests = mock.requests.length
    const statuses = fake.statuses.length
    await sleep(100)
    expect(queueFiles().length).toBe(files)
    expect(mock.requests.length).toBe(requests)
    expect(fake.statuses.length).toBe(statuses)
  })

  it('stop() right after start() leaves nothing running', async () => {
    const plugin = createPlugin(fake.app, { intervalMs: 10, align: false })
    plugin.start(config(), () => {})
    await plugin.stop()
    await sleep(60)
    expect(queueFiles()).toEqual([])
    expect(mock.requests).toHaveLength(0)
    expect(fake.activeSubscriptions()).toBe(0)
  })

  it('a restart picks up records left from the previous run', async () => {
    mock.setMode('500')
    const p1 = createPlugin(fake.app, { intervalMs: 20, align: false })
    p1.start(config(), () => {})
    await until(() => queueFiles().length >= 2)
    await p1.stop()
    const left = queueFiles().length

    mock.setMode('ok')
    const p2 = createPlugin(fake.app, { intervalMs: 60_000, align: false })
    p2.start(config(), () => {})
    await until(() => mock.records.size === left)
    await until(() => queueFiles().length === 0) // deleted a moment after the server has them
    await p2.stop()
    expect(queueFiles()).toEqual([])
  })

  it('401: shows an error, keeps queuing, never leaks the key', async () => {
    mock.setMode('401')
    const plugin = createPlugin(fake.app, { intervalMs: 20, align: false, baseBackoffMs: 10 })
    plugin.start(config(), () => {})
    await until(() => (fake.lastError() ?? '').includes('API key'))
    await until(() => queueFiles().length >= 3)
    await plugin.stop()
    expect(fake.lastError()).toMatch(/^Server rejected API key \(401\) — update the key in plugin config/)
    expect(mock.requests).toHaveLength(1) // not retried
    expect([...fake.statuses, ...fake.errors, ...fake.logs].join('\n')).not.toContain(API_KEY)
  })

  it('waits for a valid clock, then starts on GPS time', async () => {
    const plugin = createPlugin(fake.app, {
      intervalMs: 20,
      align: false,
      clockFloor: new Date(Date.now() + 365 * 86_400_000), // system clock "too early"
    })
    plugin.start(config(), () => {})
    await until(() => (fake.lastStatus() ?? '').startsWith('Waiting for valid clock'))
    await sleep(60)
    expect(queueFiles()).toEqual([])

    fake.emit([{ path: 'navigation.datetime', value: new Date(Date.now() + 366 * 86_400_000).toISOString() }])
    await until(() => mock.records.size >= 1)
    await plugin.stop()
    expect(fake.statuses.join('\n')).toMatch(/system clock differs from GPS/)
  })

  it('uses only configured battery ids', async () => {
    const plugin = createPlugin(fake.app, { intervalMs: 20, sampleMs: 2, align: false })
    plugin.start(config({ batteryIds: ['house'] }), () => {})
    expect(fake.subscriptions[0]!.subscribe.map((s) => s.path)).toContain('electrical.batteries.house.voltage')
    fake.emit([
      { path: 'electrical.batteries.house.voltage', value: 12.8 },
      { path: 'electrical.batteries.starter.voltage', value: 12.6 },
    ])
    await until(() => [...mock.records.values()].some((r) => r.values['electrical.batteries.house.voltage'] !== null))
    await plugin.stop()
    const values = [...mock.records.values()].find((r) => r.values['electrical.batteries.house.voltage'] !== null)!.values
    expect(values['electrical.batteries.house.voltage']).toMatchObject({ avg: 12.8 })
    expect(values).not.toHaveProperty('electrical.batteries.starter.voltage')
  })
})
