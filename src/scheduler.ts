import type { ClockGate, ClockState } from './clock'
import type { SampleRecord, Sampler } from './sampler'
import type { UnderWay } from './underway'

const MINUTE = 60_000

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
  /**
   * A short first record this long after the start (default 15 s), uploaded at once, so whoever
   * just saved the settings sees whether the connection works instead of waiting for the interval's
   * end. Skipped when the next boundary is less than twice this away. 0 = off.
   */
  firstRecordMs?: number
  /** One record per minute while this says the boat is under way, else one per interval; only with `align`. None: always per interval. */
  underWay?: UnderWay | undefined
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
 *
 * With `underWay` it wakes at every whole minute as well: under way that minute's end is a record's end; lying still the
 * seconds go on adding up until the interval's. So the record in which the boat leaves is shorter, and no second is lost.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null
  private sampleTimer: NodeJS.Timeout | null = null
  private stopped = true
  private ticking: Promise<void> | null = null
  private readonly wallNow: () => number
  private readonly monoNow: () => number
  /** Wall time the next record's interval starts at: the start, then each record's end (or a discarded interval's). */
  private since = 0
  private first = false
  /** The boundary of the last wake-up: a timer may fire a little before it, and must not do so twice. */
  private woken = 0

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
    this.since = this.wallNow()
    this.first = true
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
      const now = this.monoNow()
      this.d.sampler.sample(now)
      if (this.d.underWay) {
        const { sog, position } = this.d.sampler.movement(now)
        this.d.underWay.add(sog, position)
      }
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

  /** Delay until the next wake-up: the interval's end, with `underWay` also the minute's. */
  private nextWake(now: number): number {
    if (!this.d.underWay) return this.nextDelay(now)
    // just before the boundary it was woken for: count from that one
    const from = this.woken > now && this.woken - now < 1000 ? this.woken : now
    const minute = Math.floor(from / MINUTE) * MINUTE + MINUTE
    return Math.max(1, Math.min(minute, from + this.nextDelay(from)) - now)
  }

  /** At a wake-up: a record, or nothing yet when the boat lies still and the interval goes on. */
  private async wake(): Promise<void> {
    if (this.d.underWay) {
      const end = this.recordTime(this.wallNow())
      this.woken = end
      const i = this.d.intervalMs
      // not `<`: the clock may have been set back
      const over = Math.floor(end / i) !== Math.floor(this.since / i)
      if (!this.d.underWay.minute() && !over) return
    }
    await this.tick()
  }

  /** Record timestamp (end of the interval): the boundary nearest to `now` when aligned. */
  recordTime(now: number = this.wallNow()): number {
    const i = this.d.intervalMs
    if (!this.d.align) return now
    const end = Math.round(now / i) * i
    if (!this.d.underWay) return end
    const minute = Math.round(now / MINUTE) * MINUTE
    return Math.abs(minute - now) < Math.abs(end - now) ? minute : end
  }

  /**
   * End of an interval: record, queue, upload. Never throws. `early` = the short first record after
   * the start: stamped with the current second instead of a boundary.
   */
  async tick(early = false): Promise<TickResult> {
    let result: TickResult
    try {
      const now = this.wallNow()
      const clock = this.d.clock.state(now)
      const end = early ? Math.round(now / 1000) * 1000 : this.recordTime(now)
      // the time since the start or the last record, never more than the interval (the clock may have jumped)
      const full = Math.max(1, Math.round(this.d.intervalMs / 1000))
      const covered = Math.min(full, Math.max(1, Math.round((end - this.since) / 1000)))
      this.since = end
      if (!clock.valid) {
        // No trustworthy time to stamp it with: drop this interval's samples.
        this.d.sampler.reset()
        result = { kind: 'waitingForClock' }
      } else {
        const record = this.d.sampler.takeRecord(new Date(end), this.monoNow(), covered)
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
    const firstMs = this.d.firstRecordMs ?? 15_000
    const early = this.first && firstMs > 0 && this.nextDelay() >= 2 * firstMs
    this.first = false
    this.timer = setTimeout(() => {
      this.timer = null
      this.ticking = (early ? this.tick(true).then(() => undefined) : this.wake()).then(() => {
        this.ticking = null
        this.schedule()
      })
    }, early ? firstMs : this.nextWake(this.wallNow()))
  }
}
