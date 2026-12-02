import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { contract, validator } from './helpers/contract'
import { type MockIngestServer, startMockIngestServer } from './mock/mockIngestServer'

const KEY = 'mock-key'
const example = contract.paths['/api/v1/ingest']!.post.requestBody.content['application/json'].examples.twoIntervals.value
const validateResponse = validator('IngestResponse')

let mock: MockIngestServer
beforeEach(async () => {
  mock = await startMockIngestServer({ apiKey: KEY })
})
afterEach(async () => {
  await mock.close()
})

async function post(body: unknown, gzip = true) {
  const json = JSON.stringify(body)
  const res = await fetch(`${mock.url}/api/v1/ingest`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
      ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
    },
    body: gzip ? gzipSync(json) : json,
  })
  return { status: res.status, body: (await res.json()) as any }
}

describe('mock ingest server (schemaVersion 2)', () => {
  it('stores the contract example, gzip and plain, and dedups resends', async () => {
    const first = await post(example)
    expect(first).toEqual({ status: 200, body: { accepted: 2, duplicates: 0 } })
    expect(validateResponse(first.body)).toBeNull()
    expect(await post(example, false)).toEqual({ status: 200, body: { accepted: 0, duplicates: 2 } })
    expect(mock.records.size).toBe(2)
    const stored = mock.records.get(`${example.boatId}|2026-12-01T10:00:00.000Z`)!
    expect(stored.intervalSeconds).toBe(300)
    expect(stored.values['navigation.speedOverGround']).toEqual({ avg: 3.12, min: 2.71, max: 4.05, n: 300 })
  })

  it('rejects schemaVersion 1 with 422', async () => {
    const res = await post({ ...example, schemaVersion: 1 })
    expect(res.status).toBe(422)
    expect(res.body.message).toMatch(/schemaVersion 1/)
  })

  it('rejects a batch with one bad record completely', async () => {
    const bad = { ...example.records[1], values: { 'navigation.speedOverGround': 3.3 } }
    const res = await post({ ...example, records: [example.records[0], bad] })
    expect(res.status).toBe(422)
    expect(res.body.message).toMatch(/navigation\.speedOverGround/)
    expect(mock.records.size).toBe(0)
  })

  it('answers more than 1000 records with 413', async () => {
    const records = Array.from({ length: 1001 }, (_, i) => ({ ...example.records[0], ts: new Date(i * 300_000).toISOString() }))
    expect((await post({ ...example, records })).status).toBe(413)
  })
})
