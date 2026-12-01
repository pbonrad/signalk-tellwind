import {
  ATTITUDE_KEYS,
  ATTITUDE_PATH,
  BATTERY_FIELDS,
  batteryKey,
  finiteNumber,
  parseBatteryPath,
  POSITION_PATH,
  type RecordValue,
  SCALAR_PATHS,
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
