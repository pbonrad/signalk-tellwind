import { type Coordinate, distance, NM, type Position, toPosition } from './geo'

/** Reached: this close (m) to the waypoint, less where the legs are short (a winding channel must not be cut). */
const CIRCLE = 0.05 * NM
const MIN_CIRCLE = 15
/** Passing the line across the waypoint counts this far (m) to its sides. */
const ABEAM = NM / 4
/** Missed: this much (m) farther from the waypoint than at the closest, less where the legs are short. */
const RECEDED = 100
/** So many position fixes in a row must agree: one wrong fix moves nothing. */
const FIXES = 3
const RAD = Math.PI / 180

/** The three points that count, seen from the waypoint on a plane (m). */
function around(at: Position) {
  const cos = Math.cos(at.latitude * RAD)
  return (p: Position) => ({ x: ((((p.longitude - at.longitude) % 360) + 540) % 360 - 180) * cos * 60 * NM, y: (p.latitude - at.latitude) * 60 * NM })
}

type Point = { x: number; y: number }
/** From a point to a leg that starts or ends at the waypoint (the origin) and leads to or from `end`. */
function toLeg(p: Point, end: Point): number {
  const square = end.x ** 2 + end.y ** 2
  const f = square === 0 ? 0 : Math.min(1, Math.max(0, (p.x * end.x + p.y * end.y) / square))
  return Math.hypot(p.x - f * end.x, p.y - f * end.y)
}

/** Reached, or passed not far from it: beyond the line through the waypoint at right angles to the leg that leads there. */
export function passed(boat: Position, from: Position | null, point: Position, next: Position): boolean {
  const legs = [distance(point, next), ...(from ? [distance(from, point)] : [])].filter((d) => d > 1)
  if (distance(boat, point) <= Math.min(CIRCLE, Math.max(MIN_CIRCLE, Math.min(...legs) / 2))) return true
  if (!from) return false
  const plane = around(point)
  const [b, f] = [plane(boat), plane(from)]
  const length = Math.hypot(f.x, f.y)
  if (length < 1) return false
  const beyond = -(b.x * f.x + b.y * f.y) / length
  const abeam = Math.abs(b.x * f.y - b.y * f.x) / length
  return beyond > 0 && abeam <= ABEAM
}

/**
 * When a course moves on to the route's next waypoint (Signal K up to 2.38 only raises an alert there): it is reached,
 * passed, or missed. Missed (owner's idea): the boat gets away from it and closer to the one after it. A long tack does
 * that too, well before the waypoint; so the boat must also be nearer to the next leg than to the one it is on.
 */
export class Advance {
  private key = ''
  private closest = { distance: Infinity, next: Infinity }
  private fixes = 0
  private lastFix = NaN

  /**
   * The waypoint to steer for now (zero-based in the direction sailed), `index` while nothing changes.
   * `points`: in the direction sailed; `before`: where the leg to the first point starts; `fixAt`: when the boat was there.
   */
  next(route: string, points: readonly Coordinate[], index: number, before: Position | null, boat: Position, fixAt: number): number {
    const key = `${route} ${index}`
    if (key !== this.key) {
      this.key = key
      this.closest = { distance: Infinity, next: Infinity }
      this.fixes = 0
    }
    if (fixAt === this.lastFix || index < 0 || index >= points.length - 1) return index
    this.lastFix = fixAt
    const at = (i: number): Position | null => (i < 0 ? before : toPosition(points[i]!))
    const hasPassed = (i: number) => passed(boat, at(i - 1), at(i)!, at(i + 1)!)
    if (!hasPassed(index) && !this.missed(boat, at(index - 1), at(index)!, at(index + 1)!)) {
      this.fixes = 0
      return index
    }
    if (++this.fixes < FIXES) return index
    this.fixes = 0
    let to = index + 1
    while (to < points.length - 1 && hasPassed(to)) to++ // short legs: several at once
    return to
  }

  private missed(boat: Position, from: Position | null, point: Position, next: Position): boolean {
    const now = { distance: distance(boat, point), next: distance(boat, next) }
    if (now.distance < this.closest.distance) this.closest = now
    const enough = Math.min(RECEDED, Math.max(MIN_CIRCLE, distance(point, next) / 4))
    if (!from || now.distance - this.closest.distance < enough || this.closest.next - now.next < enough / 2) return false
    const plane = around(point)
    const b = plane(boat)
    return toLeg(b, plane(next)) < toLeg(b, plane(from))
  }
}
