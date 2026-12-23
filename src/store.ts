import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { Coordinate } from './geo'

export interface PlanRoute {
  id: string
  name: string
  hash: string
  provider: string | null
}

export interface StoredRoute extends PlanRoute {
  startName: string | null
  endName: string | null
  distance: number
  coordinates: Coordinate[]
}

export interface Destination {
  routeId: string
  reverse: boolean
  setAt: string
  along: number | null
}

export interface Command {
  id: string
  action: 'start' | 'stop'
  routeId: string | null
  reverse: boolean
  along: number | null
  replace: boolean
  expiresInSeconds: number
}

/** A change made on board that the server does not have yet. */
export type Change = { kind: 'put'; id: string; provider: string | null; coordinates: Coordinate[] } | { kind: 'delete'; id: string }

export interface State {
  /** Every route of the plan whose line is known, by id; also those other providers store. */
  routes: Record<string, StoredRoute>
  /** Routes on board whose line the server has under another id. */
  aliases: Record<string, string>
  destination: Destination | null
  outbox: Change[]
  /** `setAt` of the destination whose route was started on leaving: once each. */
  startedFor: string | null
  /** The course started by Tellwind (route and direction): only that one is moved on. */
  following: string | null
}

const empty = (): State => ({ routes: {}, aliases: {}, destination: null, outbox: [], startedFor: null, following: null })

/** What the plugin knows of routes, kept on disk so it works without internet. Commands are never kept. */
export class Store {
  state: State = empty()
  private writing: Promise<void> = Promise.resolve()
  /** Counts the changes made on board; the last one of each route. */
  changes = 0
  private readonly changedAt = new Map<string, number>()

  constructor(
    private readonly file: string,
    private readonly log: (msg: string) => void = () => {},
  ) {}

  async load(): Promise<void> {
    try {
      const read = JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<State> | null
      if (read && typeof read === 'object') this.state = { ...empty(), ...read }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`routes file not readable, starting afresh: ${(err as Error).message}`)
    }
  }

  /** Atomic (tmp + rename), one write after the other. */
  save(): Promise<void> {
    this.writing = this.writing.then(async () => {
      const tmp = `${this.file}.tmp`
      try {
        await fs.mkdir(path.dirname(this.file), { recursive: true })
        await fs.writeFile(tmp, JSON.stringify(this.state))
        await fs.rename(tmp, this.file)
      } catch (err) {
        this.log(`routes file not written: ${(err as Error).message}`)
      }
    })
    return this.writing
  }

  /** Whether the route was changed on board after that many changes: what the server said before is out of date. */
  changedSince(id: string, changes: number): boolean {
    return (this.changedAt.get(id) ?? 0) > changes
  }

  /** A newer change of the same route replaces the waiting one. */
  enqueue(change: Change): void {
    this.changedAt.set(change.id, ++this.changes)
    this.state.outbox = [...this.state.outbox.filter((c) => c.id !== change.id), change]
  }
}
