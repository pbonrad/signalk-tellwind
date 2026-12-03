import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileQueue, fileNameFor, REJECTED_DIR } from '../src/queue'
import type { SampleRecord } from '../src/sampler'

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-queue-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
}, 60_000) // the backlog test leaves 20 000 files: slow to delete on Windows

/** Record at minute m after 10:00. */
function rec(m: number, v = m): SampleRecord {
  const ts = new Date(Date.UTC(2026, 11, 1, 10, m)).toISOString()
  return {
    ts,
    intervalSeconds: 60,
    samples: 60,
    values: { 'navigation.speedOverGround': { avg: v, min: v, max: v, n: 60 }, 'navigation.headingTrue': null },
  }
}

async function queue(maxRecords = 100) {
  const q = new FileQueue(dir, { maxRecords, maxRejected: 3 })
  await q.init()
  return q
}

describe('FileQueue', () => {
  it('uses colon-free, time-sortable file names', () => {
    expect(fileNameFor('2026-12-01T10:00:00.000Z')).toBe('2026-12-01T10-00-00.000Z.json')
  })

  it('enqueues and returns records oldest first, unchanged', async () => {
    const q = await queue()
    await q.enqueue(rec(10))
    await q.enqueue(rec(0))
    await q.enqueue(rec(5))
    const batch = await q.peekBatch(10)
    expect(batch.map((b) => b.record)).toEqual([rec(0), rec(5), rec(10)])
    expect(await q.count()).toBe(3)
  })

  it('peekBatch limits the size and does not remove anything', async () => {
    const q = await queue()
    for (let m = 0; m < 5; m++) await q.enqueue(rec(m))
    expect((await q.peekBatch(2)).map((b) => b.record.ts)).toEqual([rec(0).ts, rec(1).ts])
    expect(await q.count()).toBe(5)
  })

  it('ack deletes only the given records and tolerates missing ones', async () => {
    const q = await queue()
    for (let m = 0; m < 3; m++) await q.enqueue(rec(m))
    const [first] = await q.peekBatch(1)
    await q.ack([first!.id, fileNameFor(rec(59).ts)])
    await q.ack([first!.id]) // second ack is a no-op
    expect((await q.peekBatch(10)).map((b) => b.record.ts)).toEqual([rec(1).ts, rec(2).ts])
  })

  it('a record with the same ts overwrites the previous one', async () => {
    const q = await queue()
    await q.enqueue(rec(0, 1))
    await q.enqueue(rec(0, 2))
    const batch = await q.peekBatch(10)
    expect(batch).toHaveLength(1)
    expect(batch[0]!.record.values['navigation.speedOverGround']).toMatchObject({ avg: 2 })
  })

  it('drops the oldest records beyond maxRecords', async () => {
    const q = await queue(3)
    let dropped = 0
    for (let m = 0; m < 5; m++) dropped += await q.enqueue(rec(m))
    expect(dropped).toBe(2)
    expect((await q.peekBatch(10)).map((b) => b.record.ts)).toEqual([rec(2).ts, rec(3).ts, rec(4).ts])
  })

  it('survives a restart (records persist on disk)', async () => {
    const q1 = await queue()
    await q1.enqueue(rec(1))
    const q2 = await queue()
    expect((await q2.peekBatch(10)).map((b) => b.record)).toEqual([rec(1)])
  })

  it('init removes leftovers from interrupted writes', async () => {
    fs.writeFileSync(path.join(dir, fileNameFor(rec(1).ts) + '.tmp'), '{"ts":')
    const q = await queue()
    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([])
    expect(await q.count()).toBe(0)
  })

  it('moves corrupt files to rejected/ and skips them', async () => {
    const q = await queue()
    await q.enqueue(rec(5))
    fs.writeFileSync(path.join(dir, fileNameFor(rec(1).ts)), 'not json')
    fs.writeFileSync(path.join(dir, fileNameFor(rec(2).ts)), JSON.stringify({ ...rec(2), ts: 'nope' }))
    const batch = await q.peekBatch(10)
    expect(batch.map((b) => b.record)).toEqual([rec(5)])
    expect(await q.count()).toBe(1)
    expect(await q.rejectedCount()).toBe(2)
  })

  it('sets v1 snapshots left by plugin 0.1.0 aside instead of sending them', async () => {
    const q = await queue()
    const v1 = { ts: rec(1).ts, values: { 'navigation.speedOverGround': 3.1, 'navigation.headingTrue': null } }
    fs.writeFileSync(path.join(dir, fileNameFor(v1.ts)), JSON.stringify(v1))
    await q.enqueue(rec(5))
    expect((await q.peekBatch(10)).map((b) => b.record)).toEqual([rec(5)])
    expect(fs.readdirSync(path.join(dir, REJECTED_DIR))).toEqual([fileNameFor(v1.ts)])
  })

  it('reject moves records aside and caps rejected/', async () => {
    const q = await queue()
    for (let m = 0; m < 5; m++) await q.enqueue(rec(m))
    const ids = (await q.peekBatch(5)).map((b) => b.id)
    await q.reject(ids)
    expect(await q.count()).toBe(0)
    expect(fs.readdirSync(path.join(dir, REJECTED_DIR)).sort()).toEqual(ids.slice(2)) // maxRejected 3 keeps newest
  })

  it('refuses ids that would escape the queue directory', async () => {
    const q = await queue()
    await expect(q.ack(['../outside.json'])).rejects.toThrow(/Invalid queue id/)
    await expect(q.ack(['x.txt'])).rejects.toThrow(/Invalid queue id/)
  })

  it('handles a large backlog (≈70 days offline) and caps it', async () => {
    // Seed files directly: enqueue() fsyncs each record, which is right on the boat
    // (one write per interval) but too slow to call 20k times in a unit test.
    // The boat runs Linux (Pi, Cerbo GX); Windows CI runners need over 30 s just to write 20k
    // small files, so there the same check runs with a tenth of them.
    const MAX = process.platform === 'win32' ? 2_000 : 20_000
    const N = MAX + 500
    const tsAt = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 300_000).toISOString()
    for (let i = 0; i < N; i++) {
      fs.writeFileSync(path.join(dir, fileNameFor(tsAt(i))), JSON.stringify({ ...rec(0, i), ts: tsAt(i) }))
    }
    const q = await queue(MAX)
    expect(await q.count()).toBe(N)

    const t0 = performance.now()
    const dropped = await q.enqueue({ ...rec(0, N), ts: tsAt(N) })
    const batch = await q.peekBatch(100)
    const elapsed = performance.now() - t0

    expect(dropped).toBe(501)
    expect(await q.count()).toBe(MAX)
    expect(batch).toHaveLength(100)
    expect(batch[0]!.record.ts).toBe(tsAt(501))
    expect(batch[99]!.record.ts).toBe(tsAt(600))
    expect(elapsed).toBeLessThan(2000)
  }, 60_000)
})
