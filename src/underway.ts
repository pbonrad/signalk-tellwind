import { distance, type Position } from './geo'

/** Faster than this over a minute the boat is under way (m/s): 1 kn. */
const SPEED = 1852 / 3600
/** Without a speed: farther than this (m) from where it was a minute ago, about the same. */
const MOVED = 30
/** So many minutes in a row below that, and it lies still: a lock or a bridge on the way changes nothing. */
const QUIET_MINUTES = 10

/**
 * Whether the boat is under way, for how often a record is made and nothing else: the server decides by itself what a track
 * is. A wrong guess (GPS noise at anchor) costs a few more records, never data.
 */
export class UnderWay {
  private sum = 0
  private count = 0
  private position: Position | null = null
  private before: Position | null = null
  private quiet = QUIET_MINUTES

  /** Once per second: the fresh speed over ground and position, null where there is none. */
  add(sog: number | null, position: Position | null): void {
    if (sog !== null) {
      this.sum += sog
      this.count++
    }
    this.position = position
  }

  /** At the end of each minute: whether the boat is under way. */
  minute(): boolean {
    const moving = this.count > 0 ? this.sum / this.count > SPEED : this.position !== null && this.before !== null && distance(this.before, this.position) > MOVED
    this.before = this.position
    this.sum = 0
    this.count = 0
    this.quiet = moving ? 0 : Math.min(QUIET_MINUTES, this.quiet + 1)
    return this.quiet < QUIET_MINUTES
  }
}
