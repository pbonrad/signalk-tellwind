import { CircularAccumulator, type CircularSummary, LinearAccumulator, type LinearSummary } from './aggregate'
import {
  ATTITUDE_KEYS,
  ATTITUDE_PATH,
  BATTERY_FIELDS,
  batteryKey,
  CIRCULAR_PATHS,
  COG_MIN_SOG,
  COG_PATH,
  finiteNumber,
  parseBatteryPath,
  type Position,
  POSITION_PATH,
  type RecordValue,
  SCALAR_PATHS,
  SIGNED_ANGLE_PATHS,
  SOG_PATH,
  toPosition,
} from './paths'

export interface SampleRecord {
  /** UTC ISO 8601 with milliseconds. */
  ts: string
  values: Record<string, RecordValue>
}

/**
 * Sampling strategy. The queue, uploader and payload envelope only depend on
 * this interface, so a future aggregating sampler (avg/min/max) can replace
 * the snapshot sampler. A new record format must bump `schemaVersion`.
 */
export interface Sampler {
  readonly schemaVersion: number
  /** One value update for a self-vessel path. `receivedAtMs` is a monotonic time. */
  onValue(path: string, value: unknown, receivedAtMs: number): void
  /** Mark a path as timed out by the server (source stopped sending). */
  onTimedOut(path: string): void
  /** Build the record for wall-clock time `now`. `monoNowMs` uses the same clock as `receivedAtMs`. */
  takeRecord(now: Date, monoNowMs: number): SampleRecord
}

export interface SnapshotSamplerOptions {
  stalenessMs: number
  /** Empty = every battery id seen. */
  batteryIds: readonly string[]
}

interface Cell {
  value: RecordValue
  at: number
}

export const SNAPSHOT_SCHEMA_VERSION = 1

/** v1: the latest value of each path at snapshot time, null if missing or stale. */
export class SnapshotSampler implements Sampler {
  readonly schemaVersion = SNAPSHOT_SCHEMA_VERSION
  private readonly cells = new Map<string, Cell>()
  private readonly seenBatteries = new Set<string>()
  private readonly scalar = new Set<string>(SCALAR_PATHS)
  private readonly configuredBatteries: ReadonlySet<string>

  constructor(private readonly opts: SnapshotSamplerOptions) {
    this.configuredBatteries = new Set(opts.batteryIds)
  }

  onValue(path: string, value: unknown, receivedAtMs: number): void {
    if (this.scalar.has(path)) {
      this.set(path, finiteNumber(value), receivedAtMs)
      return
    }
    if (path === POSITION_PATH) {
      this.set(POSITION_PATH, toPosition(value), receivedAtMs)
      return
    }
    if (path === ATTITUDE_PATH) {
      // Sources may send only some components; update just those present.
      // A null attitude (source reports nothing) clears both.
      if (value === null) {
        this.set(ATTITUDE_KEYS.roll, null, receivedAtMs)
        this.set(ATTITUDE_KEYS.pitch, null, receivedAtMs)
        return
      }
      if (value && typeof value === 'object') {
        const v = value as Record<string, unknown>
        if ('roll' in v) this.set(ATTITUDE_KEYS.roll, finiteNumber(v.roll), receivedAtMs)
        if ('pitch' in v) this.set(ATTITUDE_KEYS.pitch, finiteNumber(v.pitch), receivedAtMs)
      }
      return
    }
    const battery = parseBatteryPath(path)
    if (battery && this.wantsBattery(battery.id)) {
      this.seenBatteries.add(battery.id)
      this.set(path, finiteNumber(value), receivedAtMs)
    }
  }

  onTimedOut(path: string): void {
    const keys = path === ATTITUDE_PATH ? Object.values(ATTITUDE_KEYS) : [path]
    for (const k of keys) this.cells.delete(k)
  }

  takeRecord(now: Date, monoNowMs: number): SampleRecord {
    const values: Record<string, RecordValue> = {}
    const read = (key: string) => {
      values[key] = this.fresh(key, monoNowMs)
    }
    SCALAR_PATHS.forEach(read)
    read(POSITION_PATH)
    read(ATTITUDE_KEYS.roll)
    read(ATTITUDE_KEYS.pitch)
    for (const id of this.batteryIdsToRecord()) {
      for (const f of BATTERY_FIELDS) read(batteryKey(id, f))
    }
    return { ts: now.toISOString(), values }
  }

  private wantsBattery(id: string): boolean {
    return this.configuredBatteries.size === 0 || this.configuredBatteries.has(id)
  }

  private batteryIdsToRecord(): string[] {
    const ids = this.configuredBatteries.size > 0 ? [...this.configuredBatteries] : [...this.seenBatteries]
    return ids.sort()
  }

  private set(key: string, value: RecordValue, at: number): void {
    this.cells.set(key, { value, at })
  }

  private fresh(key: string, monoNowMs: number): RecordValue {
    const cell = this.cells.get(key)
    if (!cell) return null
    if (monoNowMs - cell.at > this.opts.stalenessMs) return null
    return cell.value
  }
}

// ---------------------------------------------------------------------------
// schemaVersion 2: interval aggregates
// ---------------------------------------------------------------------------

export type AggregateValue = LinearSummary | CircularSummary | Position | null

export interface AggregateRecord {
  /** End of the interval, UTC ISO 8601 with milliseconds. */
  ts: string
  intervalSeconds: number
  /** Seconds sampled in this interval. */
  samples: number
  values: Record<string, AggregateValue>
}

export interface AggregatingSamplerOptions {
  stalenessMs: number
  /** Empty = every battery id seen. */
  batteryIds: readonly string[]
  intervalSeconds: number
}

export const AGGREGATE_SCHEMA_VERSION = 2

type Accumulator = LinearAccumulator | CircularAccumulator

/**
 * v2: keeps the latest value of each path (like the snapshot sampler) and, once
 * per second (`sample()`), adds every fresh value to that path's running summary.
 * `takeRecord()` turns the summaries into one record and starts a new interval.
 *
 * Sampling on a fixed clock instead of on every update gives every second the
 * same weight, whether a source sends at 10 Hz or 1 Hz.
 */
export class AggregatingSampler {
  readonly schemaVersion = AGGREGATE_SCHEMA_VERSION
  private readonly cells = new Map<string, Cell>()
  private readonly acc = new Map<string, Accumulator>()
  private readonly seenBatteries = new Set<string>()
  private readonly scalar = new Set<string>(SCALAR_PATHS)
  private readonly configuredBatteries: ReadonlySet<string>
  private samples = 0

  constructor(private readonly opts: AggregatingSamplerOptions) {
    this.configuredBatteries = new Set(opts.batteryIds)
  }

  onValue(path: string, value: unknown, receivedAtMs: number): void {
    if (this.scalar.has(path)) {
      this.set(path, finiteNumber(value), receivedAtMs)
      return
    }
    if (path === POSITION_PATH) {
      this.set(POSITION_PATH, toPosition(value), receivedAtMs)
      return
    }
    if (path === ATTITUDE_PATH) {
      // Sources may send only some components; update just those present.
      if (value === null) {
        this.set(ATTITUDE_KEYS.roll, null, receivedAtMs)
        this.set(ATTITUDE_KEYS.pitch, null, receivedAtMs)
        return
      }
      if (value && typeof value === 'object') {
        const v = value as Record<string, unknown>
        if ('roll' in v) this.set(ATTITUDE_KEYS.roll, finiteNumber(v.roll), receivedAtMs)
        if ('pitch' in v) this.set(ATTITUDE_KEYS.pitch, finiteNumber(v.pitch), receivedAtMs)
      }
      return
    }
    const battery = parseBatteryPath(path)
    if (battery && this.wantsBattery(battery.id)) {
      this.seenBatteries.add(battery.id)
      this.set(path, finiteNumber(value), receivedAtMs)
    }
  }

  onTimedOut(path: string): void {
    const keys = path === ATTITUDE_PATH ? Object.values(ATTITUDE_KEYS) : [path]
    for (const k of keys) this.cells.delete(k)
  }

  /** One sample of every fresh value. Call once per second (monotonic time). */
  sample(monoNowMs: number): void {
    this.samples++
    const sog = this.freshNumber(SOG_PATH, monoNowMs)
    for (const key of this.numericKeys()) {
      const x = this.freshNumber(key, monoNowMs)
      if (x === null) continue
      // COG at (near) standstill is GPS noise. Unknown SOG: keep COG.
      if (key === COG_PATH && sog !== null && sog < COG_MIN_SOG) continue
      this.accumulator(key).add(x)
    }
  }

  /** Summaries of the interval ending at `end`; resets for the next interval. */
  takeRecord(end: Date, monoNowMs: number): AggregateRecord {
    const values: Record<string, AggregateValue> = {}
    for (const key of this.numericKeys()) values[key] = this.acc.get(key)?.summary() ?? null
    values[POSITION_PATH] = this.fresh(POSITION_PATH, monoNowMs) as Position | null
    const record: AggregateRecord = {
      ts: end.toISOString(),
      intervalSeconds: this.opts.intervalSeconds,
      samples: this.samples,
      values,
    }
    this.acc.clear()
    this.samples = 0
    return record
  }

  /** Every numeric record key, in a stable order (scalars, attitude, batteries). */
  private numericKeys(): string[] {
    const keys: string[] = [...SCALAR_PATHS, ATTITUDE_KEYS.roll, ATTITUDE_KEYS.pitch]
    for (const id of this.batteryIdsToRecord()) {
      for (const f of BATTERY_FIELDS) keys.push(batteryKey(id, f))
    }
    return keys
  }

  private accumulator(key: string): Accumulator {
    let a = this.acc.get(key)
    if (!a) {
      a = CIRCULAR_PATHS.has(key) ? new CircularAccumulator(SIGNED_ANGLE_PATHS.has(key)) : new LinearAccumulator()
      this.acc.set(key, a)
    }
    return a
  }

  private wantsBattery(id: string): boolean {
    return this.configuredBatteries.size === 0 || this.configuredBatteries.has(id)
  }

  private batteryIdsToRecord(): string[] {
    const ids = this.configuredBatteries.size > 0 ? [...this.configuredBatteries] : [...this.seenBatteries]
    return ids.sort()
  }

  private set(key: string, value: RecordValue, at: number): void {
    this.cells.set(key, { value, at })
  }

  private fresh(key: string, monoNowMs: number): RecordValue {
    const cell = this.cells.get(key)
    if (!cell) return null
    if (monoNowMs - cell.at > this.opts.stalenessMs) return null
    return cell.value
  }

  private freshNumber(key: string, monoNowMs: number): number | null {
    const v = this.fresh(key, monoNowMs)
    return typeof v === 'number' ? v : null
  }
}
