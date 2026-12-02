import { describe, expect, it } from 'vitest'
import { contract, validator } from './helpers/contract'
import { checkRecordV2 } from './mock/mockIngestServer'

const validateRequest = validator('IngestRequest')
const validateRecord = validator('Record')
const validateResponse = validator('IngestResponse')
const validateError = validator('Error')

const ingest = contract.paths['/api/v1/ingest']!.post
const example = ingest.requestBody.content['application/json'].examples.twoIntervals.value

const record = (values: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  ts: '2026-12-01T10:05:00.000Z',
  intervalSeconds: 300,
  samples: 300,
  values,
  ...extra,
})

describe('contract (openapi/ingest.yaml)', () => {
  it('is version 2', () => {
    expect(contract.info.version).toBe('2.0.0')
    expect(example.schemaVersion).toBe(2)
  })

  it('request example is valid', () => {
    expect(validateRequest(example)).toBeNull()
  })

  it('response examples are valid', () => {
    for (const ex of Object.values(ingest.responses['200'].content['application/json'].examples) as any[]) {
      expect(validateResponse(ex.value)).toBeNull()
    }
    for (const code of ['401', '422', '503']) {
      expect(validateError(ingest.responses[code].content['application/json'].example)).toBeNull()
    }
  })

  it('rejects schemaVersion 1 and v1 snapshot records', () => {
    expect(validateRequest({ ...example, schemaVersion: 1 })).not.toBeNull()
    const v1 = { ts: '2026-12-01T10:05:00.000Z', values: { 'navigation.speedOverGround': 3.1 } }
    expect(validateRecord(v1)).not.toBeNull()
  })

  it('rejects empty and oversized batches', () => {
    expect(validateRequest({ ...example, records: [] })).not.toBeNull()
    expect(validateRequest({ ...example, records: Array(1001).fill(example.records[0]) })).not.toBeNull()
  })
})

// Each case is checked by the contract (Ajv) and by the mock server's own checks,
// which must agree, so the mock really behaves like a server implementing the contract.
const cases: Array<[string, unknown, boolean]> = [
  ['example record 1', example.records[0], true],
  ['example record 2', example.records[1], true],
  ['all values null', record({ 'navigation.speedOverGround': null, 'navigation.position': null }), true],
  ['no values', record({}), true],
  ['partial first interval', record({}, { samples: 42 }), true],
  ['unknown key, linear', record({ 'environment.water.temperature': { avg: 290, min: 289, max: 291, n: 300 } }), true],
  ['unknown key, circular', record({ 'environment.current.setTrue': { mean: 1, spread: 0.2, n: 10 } }), true],
  ['negative wind angle', record({ 'environment.wind.angleApparent': { mean: -3.14, spread: 0, n: 1 } }), true],
  ['v1 number value', record({ 'navigation.speedOverGround': 3.1 }), false],
  ['linear missing max', record({ 'navigation.speedOverGround': { avg: 1, min: 0, n: 3 } }), false],
  ['linear extra field', record({ 'navigation.speedOverGround': { avg: 1, min: 0, max: 2, n: 3, last: 1 } }), false],
  ['linear n = 0', record({ 'navigation.speedOverGround': { avg: 1, min: 0, max: 2, n: 0 } }), false],
  ['n not an integer', record({ 'navigation.speedOverGround': { avg: 1, min: 0, max: 2, n: 1.5 } }), false],
  ['spread > 1', record({ 'navigation.headingTrue': { mean: 1, spread: 1.2, n: 3 } }), false],
  ['mean > 2π', record({ 'navigation.headingTrue': { mean: 7, spread: 0, n: 3 } }), false],
  ['latitude > 90', record({ 'navigation.position': { latitude: 91, longitude: 0 } }), false],
  ['string value', record({ 'navigation.speedOverGround': 'fast' }), false],
  ['missing intervalSeconds', { ts: '2026-12-01T10:05:00.000Z', samples: 300, values: {} }, false],
  ['missing samples', { ts: '2026-12-01T10:05:00.000Z', intervalSeconds: 300, values: {} }, false],
  ['bad ts', record({}, { ts: 'yesterday' }), false],
  ['unknown record field', record({}, { sog: 1 }), false],
]

describe('mock server record checks agree with the contract', () => {
  for (const [name, rec, valid] of cases) {
    it(`${valid ? 'accepts' : 'rejects'}: ${name}`, () => {
      expect(validateRecord(rec) === null).toBe(valid)
      expect(checkRecordV2(rec) === null).toBe(valid)
    })
  }

  // Shape per known key is stricter in the mock than in the schema (the schema can't
  // tie a shape to a key without listing every battery id): the mock also catches a
  // plugin bug like sending an angle as linear.
  it('mock rejects a known key with the wrong shape', () => {
    expect(checkRecordV2(record({ 'navigation.headingTrue': { avg: 1, min: 1, max: 1, n: 1 } }))).toMatch(/expected circular/)
    expect(checkRecordV2(record({ 'electrical.batteries.house.voltage': { mean: 1, spread: 0, n: 1 } }))).toMatch(/expected linear/)
    expect(checkRecordV2(record({ 'navigation.position': { avg: 1, min: 1, max: 1, n: 1 } }))).toMatch(/expected position/)
  })
})
