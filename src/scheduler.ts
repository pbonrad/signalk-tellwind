import type { ClockGate, ClockState } from './clock'
import type { SampleRecord, Sampler } from './sampler'

export interface SchedulerDeps {
  sampler: Sampler
  clock: ClockGate
  queue: { enqueue(r: SampleRecord): Promise<number> }
  uploader: { kick(): void }
  intervalMs: number
  /** Align snapshots to wall-clock multiples of the interval (10:00, 10:05, …). */
  align?: boolean
  wallNow?: () => number
  monoNow?: () => number
  onTick?: (result: TickResult) => void
}

export type TickResult =
  | { kind: 'snapshot'; ts: string; dropped: number; clock: ClockState }
  | { kind: 'waitingForClock' }
  | { kind: 'error'; error: unknown }

/**
 * Every interval: take a snapshot (if the clock gate is open), queue it, and
 * kick the uploader. Uses chained setTimeout so wall-clock jumps (NTP/GPS sync)
 * only affect the next delay, never cause a burst of ticks.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null
  private stopped = true
  private ticking: Promise<void> | null = null
  private readonly wallNow: () => number
  private readonly monoNow: () => number

  constructor(private readonly d: SchedulerDeps) {
    this.wallNow = d.wallNow ?? Date.now
    this.monoNow = d.monoNow ?? (() => performance.now())
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.d.uploader.kick() // send any backlog from a previous run
    this.schedule()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    await this.ticking
  }

  /** Delay until the next tick. */
  nextDelay(now: number = this.wallNow()): number {
    const i = this.d.intervalMs
    if (!this.d.align) return i
    const next = Math.floor(now / i) * i + i
    return Math.min(i, Math.max(1, next - now))
  }

  /** Snapshot timestamp: the interval boundary nearest to `now` when aligned. */
  snapshotTime(now: number = this.wallNow()): number {
    const i = this.d.intervalMs
    return this.d.align ? Math.round(now / i) * i : now
  }

  /** One sampling step. Never throws. */
  async tick(): Promise<TickResult> {
    let result: TickResult
    try {
      const now = this.wallNow()
      const clock = this.d.clock.state(now)
      if (!clock.valid) {
        result = { kind: 'waitingForClock' }
      } else {
        const record = this.d.sampler.takeRecord(new Date(this.snapshotTime(now)), this.monoNow())
        const dropped = await this.d.queue.enqueue(record)
        this.d.uploader.kick()
        result = { kind: 'snapshot', ts: record.ts, dropped, clock }
      }
    } catch (error) {
      result = { kind: 'error', error }
    }
    try {
      this.d.onTick?.(result)
    } catch {
      // status reporting must never break sampling
    }
    return result
  }

  private schedule(): void {
    if (this.stopped) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.ticking = this.tick().then(() => {
        this.ticking = null
        this.schedule()
      })
    }, this.nextDelay())
  }
}
