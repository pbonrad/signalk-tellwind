import { describe, expect, it } from 'vitest'
import { createPlugin } from '../src/plugin'
import { DEFAULTS, parseConfig, schema } from '../src/config'
import { createFakeApp } from './helpers/fakeApp'

describe('plugin skeleton', () => {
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
      'batteryIds',
      'stalenessSeconds',
      'batchSize',
      'maxQueuedRecords',
      'gzip',
    ])
  })

  it('reports an error and does not run without serverUrl/apiKey', () => {
    const fake = createFakeApp()
    const plugin = createPlugin(fake.app)
    plugin.start({}, () => {})
    expect(fake.errors[0]).toMatch(/Server URL is not set/)
    expect(fake.errors[0]).toMatch(/API key is not set/)
    plugin.stop()
  })

  it('starts with a valid config and never leaks the API key into status', () => {
    const fake = createFakeApp()
    const plugin = createPlugin(fake.app)
    plugin.start({ serverUrl: 'https://example.com', apiKey: 'secret-key-123' }, () => {})
    expect(fake.errors).toEqual([])
    expect(fake.statuses.join(' ')).not.toContain('secret-key-123')
    plugin.stop()
  })
})

describe('parseConfig', () => {
  it('applies defaults', () => {
    const { config, errors } = parseConfig({ serverUrl: 'https://x.test/', apiKey: 'k' })
    expect(errors).toEqual([])
    expect(config).toEqual({
      serverUrl: 'https://x.test',
      apiKey: 'k',
      ...DEFAULTS,
    })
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
