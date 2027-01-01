import { CircularAccumulator, type CircularSummary, LinearAccumulator, type LinearSummary } from './aggregate'
import {
  ATTITUDE_KEYS,
  AWA_PATH,
  AWS_PATH,
  HEADING_MAGNETIC_PATH,
  HEADING_TRUE_PATH,
  STW_PATH,
  TWA_PATH,
  TWD_PATH,
  TWS_PATH,
  VARIATION_PATH,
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
import { trueWind, windDirection } from './trueWind'

/**
 * How true wind was calculated in an interval, when Signal K had none: boat speed through
 * water (`stw`) or over ground (`sog`, no log); direction from the true heading (`true`) or
 * the magnetic heading plus variation (`magnetic`). Empty when nothing was calculated.
 */
export interface Calculated {
  wind?: 'stw' | 'sog'
  direction?: 'true' | 'magnetic'
}

interface Cell {
  value: RecordValue
  at: number
}

export type AggregateValue = LinearSummary | CircularSummary | Position | null

/** One interval record (schemaVersion 2, see openapi/ingest.yaml). */
export interface SampleRecord {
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

/**
 * Sampling strategy. The queue, uploader and payload envelope only depend on
 * this interface. A new record format must bump `schemaVersion`.
 */
export interface Sampler {
  readonly schemaVersion: number
  /** One value update for a self-vessel path. `receivedAtMs` is a monotonic time. */
  onValue(path: string, value: unknown, receivedAtMs: number): void
  /** Mark a path as timed out by the server (source stopped sending). */
  onTimedOut(path: string): void
  /** Add one sample of every fresh value. Called once per second (monotonic time). */
  sample(monoNowMs: number): void
  /** Record for the interval ending at `end`; starts the next interval. */
  /** `intervalSeconds`: the time the record covers, when shorter than the configured interval (after a start). */
  takeRecord(end: Date, monoNowMs: number, intervalSeconds?: number): SampleRecord
  /** Discard the current interval (e.g. no valid clock to stamp it with). */
  reset(): void
  /** The fresh speed over ground and position, null where there is none (how often a record is made: underway.ts). */
  movement(monoNowMs: number): { sog: number | null; position: Position | null }
}

type Accumulator = LinearAccumulator | CircularAccumulator

/**
 * v2: keeps the latest value of each path and, once
 * per second (`sample()`), adds every fresh value to that path's running summary.
 * `takeRecord()` turns the summaries into one record and starts a new interval.
 *
 * Sampling on a fixed clock instead of on every update gives every second the
 * same weight, whether a source sends at 10 Hz or 1 Hz.
 */
export class AggregatingSampler implements Sampler {
  readonly schemaVersion = AGGREGATE_SCHEMA_VERSION
  private readonly cells = new Map<string, Cell>()
  private readonly acc = new Map<string, Accumulator>()
  private readonly seenBatteries = new Set<string>()
  private readonly scalar = new Set<string>(SCALAR_PATHS)
  private readonly configuredBatteries: ReadonlySet<string>
  private samples = 0
  private calc: Calculated = {}
  /** What was calculated in the last record's interval (for the status line). */
  lastCalculated: Calculated = {}

  constructor(private readonly opts: AggregatingSamplerOptions) {
    this.configuredBatteries = new Set(opts.batteryIds)
  }

  onValue(path: string, value: unknown, receivedAtMs: number): void {
    if (this.scalar.has(path) || path === VARIATION_PATH) {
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
    this.sampleTrueWind(monoNowMs, sog)
  }

  /**
   * True wind for this second when Signal K has none: each of TWA, TWS and TWD is filled only
   * while its own path has no fresh value, so derived-data or the instruments always win.
   */
  private sampleTrueWind(now: number, sog: number | null): void {
    let twa = this.freshNumber(TWA_PATH, now)
    const tws = this.freshNumber(TWS_PATH, now)
    if (twa === null || tws === null) {
      const stw = this.freshNumber(STW_PATH, now)
      const tw = trueWind(this.freshNumber(AWA_PATH, now), this.freshNumber(AWS_PATH, now), stw ?? sog)
      if (tw) {
        this.calc.wind = stw !== null ? 'stw' : 'sog'
        if (twa === null) {
          twa = tw.angle
          this.accumulator(TWA_PATH).add(tw.angle)
        }
        if (tws === null) this.accumulator(TWS_PATH).add(tw.speed)
      }
    }
    if (twa === null || this.freshNumber(TWD_PATH, now) !== null) return
    const headingTrue = this.freshNumber(HEADING_TRUE_PATH, now)
    const magnetic = this.freshNumber(HEADING_MAGNETIC_PATH, now)
    const variation = this.freshNumber(VARIATION_PATH, now)
    // Course over ground is no stand-in for the heading (leeway, current, noise at low speed):
    // without a heading the direction stays empty.
    const heading = headingTrue ?? (magnetic !== null && variation !== null ? magnetic + variation : null)
    if (heading === null) return
    this.calc.direction = headingTrue !== null ? 'true' : 'magnetic'
    this.accumulator(TWD_PATH).add(windDirection(heading, twa))
  }

  /** Summaries of the interval ending at `end`; resets for the next interval. */
  takeRecord(end: Date, monoNowMs: number, intervalSeconds?: number): SampleRecord {
    const values: Record<string, AggregateValue> = {}
    for (const key of this.numericKeys()) values[key] = this.acc.get(key)?.summary() ?? null
    values[POSITION_PATH] = this.fresh(POSITION_PATH, monoNowMs) as Position | null
    const record: SampleRecord = {
      ts: end.toISOString(),
      intervalSeconds: intervalSeconds ?? this.opts.intervalSeconds,
      samples: this.samples,
      values,
    }
    this.lastCalculated = this.calc
    this.reset()
    return record
  }

  movement(monoNowMs: number): { sog: number | null; position: Position | null } {
    return { sog: this.freshNumber(SOG_PATH, monoNowMs), position: this.fresh(POSITION_PATH, monoNowMs) as Position | null }
  }

  reset(): void {
    this.acc.clear()
    this.samples = 0
    this.calc = {}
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
