/**
 * Running summaries for one interval (schemaVersion 2). Pure math, no Signal K.
 * Each accumulator takes one sample per second and is reset after each record.
 */

/** Linear value over an interval: speeds, depths, heel, pitch, battery values. */
export interface LinearSummary {
  avg: number
  min: number
  max: number
  n: number
}

/** Angle over an interval (radians). */
export interface CircularSummary {
  mean: number
  spread: number
  n: number
}

const TWO_PI = 2 * Math.PI

/**
 * Values are rounded to 4 decimals: 0.1 mm, 0.0001 rad (0.006°), 0.1 mV, 0.1 mA,
 * well below sensor resolution, and it keeps records small. Rounding is monotone,
 * so min ≤ avg ≤ max still holds afterwards.
 */
export function round4(x: number): number {
  const r = Math.round(x * 1e4) / 1e4
  return r === 0 ? 0 : r // no -0 in JSON output
}

export class LinearAccumulator {
  private n = 0
  private sum = 0
  private min = Infinity
  private max = -Infinity

  add(x: number): void {
    this.n++
    this.sum += x
    if (x < this.min) this.min = x
    if (x > this.max) this.max = x
  }

  get count(): number {
    return this.n
  }

  /** null when no sample counted. */
  summary(): LinearSummary | null {
    if (this.n === 0) return null
    const min = round4(this.min)
    const max = round4(this.max)
    // Float summing can push avg a hair outside [min, max]; clamp it.
    const avg = Math.min(max, Math.max(min, round4(this.sum / this.n)))
    return { avg, min, max, n: this.n }
  }
}

/**
 * Circular mean: average the unit vectors (sin, cos) of all angles and take the
 * direction of the result, so 350° and 10° average to 0°, not 180°.
 * spread = 1 − R, where R (0…1) is the length of the mean vector: 0 when every
 * sample points the same way, 1 when they cancel out.
 */
export class CircularAccumulator {
  private n = 0
  private sumSin = 0
  private sumCos = 0

  /** `signed`: report the mean in −π…π (wind angles) instead of 0…2π. */
  constructor(private readonly signed: boolean) {}

  add(rad: number): void {
    this.n++
    this.sumSin += Math.sin(rad)
    this.sumCos += Math.cos(rad)
  }

  get count(): number {
    return this.n
  }

  summary(): CircularSummary | null {
    if (this.n === 0) return null
    let mean = Math.atan2(this.sumSin, this.sumCos) // −π…π
    if (!this.signed && mean < 0) mean += TWO_PI
    let m = round4(mean)
    if (!this.signed && m >= round4(TWO_PI)) m = 0 // 359.9999° rounds to 2π: report 0
    const r = Math.hypot(this.sumSin, this.sumCos) / this.n
    const spread = round4(Math.min(1, Math.max(0, 1 - r)))
    return { mean: m, spread, n: this.n }
  }
}
