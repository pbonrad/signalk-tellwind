import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { SampleRecord } from './sampler'

/**
 * File-based queue: one small JSON file per record, named after its timestamp
 * so lexical order == time order. Chosen over SQLite to avoid native modules
 * (Pi 5 / Venus OS) and because ~300 tiny writes/day cause negligible flash wear.
 *
 * Writes are atomic (tmp file + fsync + rename): after a power cut a record is
 * either fully there or not at all. Records are deleted only via ack().
 */

export interface QueuedRecord {
  /** File name; pass back to ack()/reject(). */
  id: string
  record: SampleRecord
}

export interface FileQueueOptions {
  maxRecords: number
  /** Rejected (server-refused or corrupt) records kept for inspection. */
  maxRejected?: number
}

const EXT = '.json'
const TMP_EXT = '.tmp'
export const REJECTED_DIR = 'rejected'

/** ISO ts → safe file name ("2026-12-01T10:00:00.000Z" → "2026-12-01T10-00-00.000Z.json"). */
export function fileNameFor(ts: string): string {
  return ts.replace(/:/g, '-') + EXT
}

/**
 * A queued file is sent only if it has the current (schemaVersion 2) record shape.
 * Anything else (corrupt, or a v1 snapshot left by plugin 0.1.0) goes to rejected/.
 */
function isRecord(x: unknown): x is SampleRecord {
  if (!x || typeof x !== 'object') return false
  const r = x as Record<string, unknown>
  return (
    typeof r.ts === 'string' &&
    !Number.isNaN(Date.parse(r.ts)) &&
    Number.isInteger(r.intervalSeconds) &&
    (r.intervalSeconds as number) >= 1 &&
    Number.isInteger(r.samples) &&
    (r.samples as number) >= 0 &&
    !!r.values &&
    typeof r.values === 'object' &&
    !Array.isArray(r.values) &&
    Object.values(r.values).every((v) => v === null || (typeof v === 'object' && !Array.isArray(v)))
  )
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
}

export class FileQueue {
  private readonly rejectedDir: string
  private readonly maxRejected: number

  constructor(
    private readonly dir: string,
    private readonly opts: FileQueueOptions,
  ) {
    this.rejectedDir = path.join(dir, REJECTED_DIR)
    this.maxRejected = opts.maxRejected ?? 1000
  }

  /** Create directories and remove leftovers of interrupted writes. */
  async init(): Promise<void> {
    await fs.mkdir(this.rejectedDir, { recursive: true })
    const names = await fs.readdir(this.dir)
    await Promise.all(names.filter((n) => n.endsWith(TMP_EXT)).map((n) => this.unlink(path.join(this.dir, n))))
  }

  /** Store a record durably, then enforce the size cap. Returns how many old records were dropped. */
  async enqueue(record: SampleRecord): Promise<number> {
    const name = fileNameFor(record.ts)
    const final = path.join(this.dir, name)
    const tmp = final + TMP_EXT
    const fh = await fs.open(tmp, 'w')
    try {
      await fh.writeFile(JSON.stringify(record))
      await fh.sync()
    } finally {
      await fh.close()
    }
    await fs.rename(tmp, final)
    return this.enforceCap()
  }

  /** Oldest `n` records. Corrupt files are moved to rejected/ and skipped. */
  async peekBatch(n: number): Promise<QueuedRecord[]> {
    const out: QueuedRecord[] = []
    for (const id of await this.list()) {
      if (out.length >= n) break
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(path.join(this.dir, id), 'utf8'))
        if (isRecord(parsed)) {
          out.push({ id, record: parsed })
          continue
        }
      } catch (err) {
        if (isEnoent(err)) continue // removed concurrently (cap or ack)
      }
      await this.reject([id])
    }
    return out
  }

  /** Delete records after the server confirmed them (2xx). Missing files are ignored. */
  async ack(ids: readonly string[]): Promise<void> {
    await Promise.all(ids.map((id) => this.unlink(path.join(this.dir, this.safe(id)))))
  }

  /** Move records the server will never accept to rejected/, keeping at most maxRejected. */
  async reject(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      const name = this.safe(id)
      try {
        await fs.rename(path.join(this.dir, name), path.join(this.rejectedDir, name))
      } catch (err) {
        if (!isEnoent(err)) throw err
      }
    }
    await this.dropOldest(this.rejectedDir, this.maxRejected)
  }

  async count(): Promise<number> {
    return (await this.list()).length
  }

  async rejectedCount(): Promise<number> {
    return (await this.list(this.rejectedDir)).length
  }

  /** Drop the oldest records beyond maxRecords. Returns how many were dropped. */
  async enforceCap(): Promise<number> {
    return this.dropOldest(this.dir, this.opts.maxRecords)
  }

  private async dropOldest(dir: string, max: number): Promise<number> {
    const names = await this.list(dir)
    const excess = names.slice(0, Math.max(0, names.length - max))
    await Promise.all(excess.map((n) => this.unlink(path.join(dir, n))))
    return excess.length
  }

  /** Record file names in `dir`, oldest first. */
  private async list(dir: string = this.dir): Promise<string[]> {
    const names = await fs.readdir(dir)
    return names.filter((n) => n.endsWith(EXT)).sort()
  }

  /** Ids come from list(), but never let one escape the queue directory. */
  private safe(id: string): string {
    const base = path.basename(id)
    if (base !== id || !id.endsWith(EXT)) throw new Error(`Invalid queue id: ${id}`)
    return id
  }

  private async unlink(file: string): Promise<void> {
    try {
      await fs.unlink(file)
    } catch (err) {
      if (!isEnoent(err)) throw err
    }
  }
}
