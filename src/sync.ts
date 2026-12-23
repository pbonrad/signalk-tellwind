import type { BoatClient } from './client'
import type { RouteShare } from './routes'
import type { Change, Command, Destination, PlanRoute, Store, StoredRoute } from './store'
import { backoffDelay } from './uploader'

interface Plan {
  rev: string
  routes: PlanRoute[]
  deleted: Array<{ id: string; provider: string }>
  destination: Destination | null
  command: Command | null
}

const COMPARE_EVERY = 10 * 60_000

/** The server has no such endpoint (older than Tellwind 0.26) or refuses the key: over until the plugin restarts. */
class Ended extends Error {}
class Refused extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number | null,
  ) {
    super(message)
  }
}

export interface SyncOptions {
  client: BoatClient
  store: Store
  routes: RouteShare
  onCommand: (command: Command, receivedAt: number) => Promise<void>
  /** Monotonic ms. */
  now: () => number
  log: (msg: string) => void
  /** How long the server may hold a request (s). */
  waitSeconds?: number
  baseBackoffMs?: number
  random?: () => number
}

/**
 * Keeps routes and destination the same as on the server: sends what changed on board, then holds a request open that
 * the server answers when something changes there. Without internet the last plan stays in use and changes wait.
 */
export class Sync {
  private rev: string | null = null
  private stopped = false
  private comparedAt = -Infinity
  private deleted: Plan['deleted'] = []
  private flushing: Promise<void> | null = null
  private failures = 0
  private wake: (() => void) | null = null
  private running: Promise<void> = Promise.resolve()

  constructor(private readonly o: SyncOptions) {}

  start(): void {
    this.running = this.run()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.o.client.stop()
    this.wake?.()
    await this.running
    await this.flushing?.catch(() => {})
  }

  /** Something waits in the outbox. */
  kick(): void {
    if (this.stopped || this.failures > 0) return // when backing off, the next round sends it
    this.flush().catch((err: Error) => this.o.log(`route not sent yet: ${err.message}`))
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.round()
        this.failures = 0
      } catch (err) {
        if (this.stopped) return
        if (err instanceof Ended) {
          this.stopped = true
          this.o.log(`routes and course: ${err.message}`)
          return
        }
        this.failures++
        const cap = err instanceof Refused ? 30 * 60_000 : 60_000 // no network: retrying costs the server nothing
        const delay = Math.max(backoffDelay(this.failures, this.o.baseBackoffMs ?? 5_000, cap, this.o.random ?? Math.random), Math.min((err as Refused).retryAfterMs ?? 0, 3_600_000))
        this.o.log(`routes and course: ${(err as Error).message}; again in ${Math.round(delay / 1000)} s`)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay)
          this.wake = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      }
    }
  }

  /** One exchange with the server; public for tests. */
  async round(): Promise<void> {
    await this.flush()
    await this.deleteOnBoard()
    const wait = this.rev === null ? 0 : (this.o.waitSeconds ?? 50)
    const { changes } = this.o.store
    const res = this.check(
      await this.o.client.request('GET', 'plan', { query: { ...(this.rev === null ? {} : { rev: this.rev }), wait: String(wait) }, timeoutMs: (wait + 30) * 1000 }),
    )
    const receivedAt = this.o.now()
    if (res.status === 200) await this.apply(res.body as Plan, receivedAt, changes)
    // now and then again: a provider may start later than this plugin, or save without telling
    if (receivedAt - this.comparedAt >= COMPARE_EVERY) {
      this.comparedAt = receivedAt
      await this.o.routes.compare((id) => this.deleted.some((d) => d.id === id))
    }
  }

  /** `missing`: a 404 means there is no such route; else the server does not know the endpoint. */
  private check<T extends { status: number; retryAfterMs: number | null }>(res: T, missing = false): T {
    if (res.status === 401 || res.status === 403) throw new Ended(`the server refuses the API key (${res.status})`)
    if (res.status === 404 && !missing) throw new Ended('the server is older than Tellwind 0.26')
    if (res.status === 429 || res.status >= 500) throw new Refused(`HTTP ${res.status}`, res.retryAfterMs)
    return res
  }

  /** `changes`: made on board before the plan was asked for; later ones the server may not have known. */
  private async apply(plan: Plan, receivedAt: number, changes: number): Promise<void> {
    const { store } = this.o
    const { state } = store
    let outdated = false
    const keep = (id: string) => {
      if (state.outbox.some((c) => c.id === id)) return true
      if (!store.changedSince(id, changes)) return false
      return (outdated = true)
    }
    const announce: string[] = []
    for (const r of plan.routes) {
      if (keep(r.id)) continue
      const known = state.routes[r.id]
      if (known?.hash === r.hash && known.name === r.name && known.provider === r.provider) continue
      const res = this.check(await this.o.client.request('GET', `routes/${r.id}`), true)
      if (res.status !== 200) continue // deleted meanwhile: the next plan says so
      if (keep(r.id)) continue // changed on board meanwhile
      state.routes[r.id] = res.body as StoredRoute
      announce.push(r.id)
    }
    const planned = new Set(plan.routes.map((r) => r.id))
    for (const id of Object.keys(state.routes)) {
      if (planned.has(id) || keep(id)) continue
      const own = state.routes[id]!.provider === null
      delete state.routes[id]
      if (own) announce.push(id)
    }
    for (const [id, to] of Object.entries(state.aliases)) if (!planned.has(to)) delete state.aliases[id]
    state.destination = plan.destination
    this.deleted = plan.deleted
    this.rev = outdated ? null : plan.rev // null: ask again at once
    await this.o.store.save()
    for (const id of announce) if (!state.routes[id] || state.routes[id]!.provider === null) this.o.routes.announce(id)
    if (plan.command) await this.o.onCommand(plan.command, receivedAt)
  }

  /** Routes of other providers deleted in Tellwind; what fails is tried again in the next round. */
  private async deleteOnBoard(): Promise<void> {
    for (const { id, provider } of [...this.deleted]) {
      if (!(await this.o.routes.deleteOnBoard(id, provider))) continue
      this.check(await this.o.client.request('DELETE', `routes/${id}`))
      this.deleted = this.deleted.filter((d) => d.id !== id)
    }
  }

  private flush(): Promise<void> {
    this.flushing ??= this.sendAll().finally(() => (this.flushing = null))
    return this.flushing
  }

  private async sendAll(): Promise<void> {
    const { state } = this.o.store
    for (let c = state.outbox[0]; c && !this.stopped; c = state.outbox[0]) {
      await this.send(c)
      state.outbox = state.outbox.filter((x) => x !== c) // a newer change of the same route has replaced it
      await this.o.store.save()
    }
  }

  private async send(c: Change): Promise<void> {
    const { client, store, routes, log } = this.o
    const { state } = store
    if (c.kind === 'delete') {
      this.check(await client.request('DELETE', `routes/${c.id}`))
      return
    }
    const res = this.check(await client.request('PUT', `routes/${c.id}`, { body: { provider: c.provider, coordinates: c.coordinates } }))
    if (res.status !== 200) {
      log(`route ${c.id} not taken by the server (HTTP ${res.status})`)
      if (c.provider === null) this.forget(c.id)
      return
    }
    const { id, outcome } = res.body as { id: string; outcome: string }
    if (outcome === 'deleted') {
      if (c.provider === null) this.forget(c.id)
    } else if (id !== c.id) {
      // the same line is there already, under another id
      if (c.provider === null) this.forget(c.id)
      else state.aliases[c.id] = id
    }
    routes.courseChanged()
  }

  private forget(id: string): void {
    delete this.o.store.state.routes[id]
    this.o.routes.announce(id)
  }
}
