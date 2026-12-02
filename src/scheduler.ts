import type { ClockGate, ClockState } from './clock'
import type { SampleRecord, Sampler } from './sampler'

export interface SchedulerDeps {
  sampler: Sampler
  clock: ClockGate
  queue: { enqueue(r: SampleRecord): Promise<number> }
  uploader: { kick(): void }
  intervalMs: number
  /** Sampling period within the interval (default 1000 ms = once per second). */
  sampleMs?: number
  /** Align records to wall-clock multiples of the interval (10:00, 10:05, …). */
  align?: boolean
  wallNow?: () => number
  monoNow?: () => number
  onTick?: (result: TickResult) => void
}

export type TickResult =
  | { kind: 'record'; ts: string; samples: number; dropped: number; clock: ClockState }
  | { kind: 'waitingForClock' }
  | { kind: 'error'; error: unknown }

/**
 * Once per second: let the sampler add a sample. Every interval: build the
 * record (if the clock gate is open), queue it, and kick the uploader. The
 * interval uses chained setTimeout so wall-clock jumps (NTP/GPS sync) only
 * affect the next delay, never cause a burst of ticks.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null
  private sampleTimer: NodeJS.Timeout | null = null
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
    this.sampleTimer = setInterval(() => this.sample(), this.d.sampleMs ?? 1000)
    this.sampleTimer.unref?.()
    this.schedule()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    if (this.sampleTimer) clearInterval(this.sampleTimer)
    this.timer = null
    this.sampleTimer = null
    await this.ticking
  }

  /** One per-second sample. Never throws. */
  sample(): void {
    try {
      this.d.sampler.sample(this.monoNow())
    } catch {
      // a sampling bug must not stop the timer; the interval just has fewer samples
    }
  }

  /** Delay until the next tick. */
  nextDelay(now: number = this.wallNow()): number {
    const i = this.d.intervalMs
    if (!this.d.align) return i
    const next = Math.floor(now / i) * i + i
    return Math.min(i, Math.max(1, next - now))
  }

  /** Record timestamp (end of the interval): the boundary nearest to `now` when aligned. */
  recordTime(now: number = this.wallNow()): number {
    const i = this.d.intervalMs
    return this.d.align ? Math.round(now / i) * i : now
  }

  /** End of an interval: record, queue, upload. Never throws. */
  async tick(): Promise<TickResult> {
    let result: TickResult
    try {
      const now = this.wallNow()
      const clock = this.d.clock.state(now)
      if (!clock.valid) {
        // No trustworthy time to stamp it with: drop this interval's samples.
        this.d.sampler.reset()
        result = { kind: 'waitingForClock' }
      } else {
        const record = this.d.sampler.takeRecord(new Date(this.recordTime(now)), this.monoNow())
        const dropped = await this.d.queue.enqueue(record)
        this.d.uploader.kick()
        result = { kind: 'record', ts: record.ts, samples: record.samples, dropped, clock }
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
