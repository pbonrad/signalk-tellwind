import type { Delta, ResourceProviderMethods, ServerAPI } from '@signalk/server-api'
import { distance, toPosition, type Coordinate } from './geo'
import type { Store, StoredRoute } from './store'

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const MAX_POINTS = 20_000
/** A provider that does not say who it is: Signal K then finds the owner of a route itself. */
const UNKNOWN_PROVIDER = 'unknown'

/** The line of a Signal K route resource; undefined for anything else. */
export function lineOf(resource: unknown): Coordinate[] | undefined {
  const geometry = (resource as { feature?: { geometry?: { type?: unknown; coordinates?: unknown } } } | null)?.feature?.geometry
  if (geometry?.type !== 'LineString' || !Array.isArray(geometry.coordinates)) return undefined
  const line: Coordinate[] = []
  for (const c of geometry.coordinates as unknown[]) {
    if (!Array.isArray(c) || !Number.isFinite(c[0]) || !Number.isFinite(c[1]) || Math.abs(c[0]) > 180 || Math.abs(c[1]) > 90) return undefined
    line.push([c[0], c[1]])
  }
  return line.length >= 2 && line.length <= MAX_POINTS ? line : undefined
}

const same = (a: readonly Coordinate[], b: readonly Coordinate[]): boolean =>
  a.length === b.length && a.every((c, i) => Math.abs(c[0]! - b[i]![0]!) < 1e-6 && Math.abs(c[1]! - b[i]![1]!) < 1e-6)

/** As Signal K's Resources API gives a route. */
export function asResource(r: StoredRoute): Record<string, unknown> {
  const last = r.coordinates.length - 1
  return {
    name: r.name,
    description: 'Planned in Tellwind. Not for navigation: check it on the chart.',
    distance: Math.round(r.distance),
    feature: {
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: r.coordinates },
      properties: {
        coordinatesMeta: r.coordinates.map((_, i) => ({ name: (i === 0 ? r.startName : i === last ? r.endName : null) ?? `WP${i + 1}` })),
      },
    },
  }
}

const notFound = (id: string) => Object.assign(new Error(`Route not found: ${id}`), { code: 'ENOENT' })

export interface RouteShareOptions {
  app: ServerAPI
  pluginId: string
  store: Store
  /** Something is waiting for the server. */
  onChange: () => void
  /** The route Signal K follows now (its id), null without one. */
  followed: () => string | null
  log: (msg: string) => void
}

/**
 * The boat's routes in Signal K: Tellwind's own are provided from here, those of other providers are passed on to the
 * server. A route being followed keeps the line it was started with, whatever happens to it meanwhile: Signal K would
 * else move the next waypoint under the pilot.
 */
export class RouteShare {
  private frozen: StoredRoute | null = null
  /** Deletions carried out for the server: their message must not come back as one made on board. */
  private readonly deleting = new Set<string>()

  constructor(private readonly o: RouteShareOptions) {}

  private get routes() {
    return this.o.store.state.routes
  }

  /** Call whenever the course changes. */
  courseChanged(): void {
    const id = this.o.followed()
    if (this.frozen && this.frozen.id !== id) {
      const { id: before, hash } = this.frozen
      this.frozen = null
      if (this.routes[before]?.hash !== hash) this.announce(before)
    }
    const route = id ? this.routes[id] : undefined
    if (!this.frozen && route && route.provider === null) this.frozen = route
  }

  /** Tellwind's own route as given to Signal K. */
  private own(id: string): StoredRoute | undefined {
    if (this.frozen?.id === id) return this.frozen
    const r = this.routes[id]
    return r?.provider === null ? r : undefined
  }

  readonly methods: ResourceProviderMethods = {
    listResources: async (query) => {
      const ids = new Set(Object.values(this.routes).filter((r) => r.provider === null).map((r) => r.id))
      if (this.frozen) ids.add(this.frozen.id)
      let list = [...ids].map((id) => this.own(id)!)
      const box = bounds(query.bbox)
      if (box) list = list.filter((r) => r.coordinates.some(([x, y]) => x! >= box[0]! && x! <= box[2]! && y! >= box[1]! && y! <= box[3]!))
      const position = Array.isArray(query.position) ? query.position : undefined
      const within = Number(query.distance)
      if (position && within > 0) {
        const from = toPosition(position as Coordinate)
        list = list.filter((r) => r.coordinates.some((c) => distance(from, toPosition(c)) <= within))
      }
      const limit = Number(query.limit)
      if (limit > 0) list = list.slice(0, limit)
      return Object.fromEntries(list.map((r) => [r.id, this.resource(r)]))
    },
    getResource: async (id, property) => {
      const r = this.own(id)
      if (!r) throw notFound(id)
      const resource = this.resource(r)
      if (!property) return resource
      const value = property.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), resource)
      if (value === undefined) throw notFound(`${id}/${property}`)
      return { value, timestamp: resource.timestamp, $source: this.o.pluginId }
    },
    setResource: async (id, value) => {
      const line = lineOf(value)
      if (!UUID.test(id) || !line) throw new Error('Not a valid route')
      const key = id.toLowerCase()
      if (this.frozen?.id === key && !same(this.frozen.coordinates, line)) throw new Error('This route is being followed; stop the course to change it')
      const before = this.own(key)
      if (before && same(before.coordinates, line)) return // named by its ends: a new name alone changes nothing
      const name = typeof value.name === 'string' && value.name ? value.name : 'New route'
      this.routes[key] = {
        id: key, name, hash: 'local', provider: null, startName: null, endName: null, coordinates: line,
        distance: line.reduce((sum, c, i) => (i ? sum + distance(toPosition(line[i - 1]!), toPosition(c)) : 0), 0),
      }
      this.change({ kind: 'put', id: key, provider: null, coordinates: line })
    },
    deleteResource: async (id) => {
      const key = id.toLowerCase()
      if (!this.own(key)) throw notFound(id)
      if (this.frozen?.id === key) throw new Error('This route is being followed; stop the course to delete it')
      delete this.routes[key]
      this.change({ kind: 'delete', id: key })
    },
  }

  private resource(r: StoredRoute): Record<string, unknown> {
    return { ...asResource(r), timestamp: new Date().toISOString(), $source: this.o.pluginId }
  }

  private change(c: Parameters<Store['enqueue']>[0]): void {
    this.o.store.enqueue(c)
    void this.o.store.save()
    this.o.onChange()
  }

  /** Tells Signal K's clients that one of Tellwind's own routes changed or is gone. */
  announce(id: string): void {
    if (this.frozen?.id === id) return
    const r = this.own(id)
    const delta = { updates: [{ values: [{ path: `resources.routes.${id}`, value: r ? this.resource(r) : null }] }] }
    this.o.app.handleMessage(this.o.pluginId, delta as unknown as Partial<Delta>, 'v2' as never)
  }

  /** A `resources.routes.*` message: a route saved or (null) deleted in another provider. */
  onDelta(delta: Delta): void {
    for (const update of delta?.updates ?? []) {
      if (!update || !('values' in update) || !Array.isArray(update.values)) continue
      const source = String((update as { $source?: unknown }).$source ?? '')
      if (source === this.o.pluginId || source.startsWith(`${this.o.pluginId}.`)) continue
      for (const { path, value } of update.values as Array<{ path: string; value: unknown }>) {
        const id = /^resources\.routes\.([0-9a-f-]{36})$/i.exec(path ?? '')?.[1]?.toLowerCase()
        if (!id) continue
        if (value === null) {
          const known = this.routes[id]
          if (this.deleting.has(id) || !known || known.provider === null) continue
          delete this.routes[id]
          this.change({ kind: 'delete', id })
        } else void this.offer(id, value, source)
      }
    }
  }

  /** The route of another provider, when the server does not have it like this. */
  private async offer(id: string, resource: unknown, provider: string): Promise<void> {
    const line = lineOf(resource)
    if (!UUID.test(id) || !line || !provider) return
    const known = this.routes[this.o.store.state.aliases[id] ?? id]
    if (known && same(known.coordinates, line)) return
    this.change({ kind: 'put', id, provider, coordinates: line })
  }

  /**
   * Compares every other provider's routes with what the server has. Only adds and updates: a provider that is late
   * or gone must not cost a route.
   */
  async compare(isDeleted: (id: string) => boolean): Promise<void> {
    let all: Record<string, unknown>
    try {
      all = await this.o.app.resourcesApi.listResources('routes', {})
    } catch (err) {
      this.o.log(`routes on board not read: ${(err as Error).message}`)
      return
    }
    for (const [key, resource] of Object.entries(all)) {
      const id = key.toLowerCase()
      const provider = String((resource as { $source?: unknown } | null)?.$source || UNKNOWN_PROVIDER)
      if (provider === this.o.pluginId || this.routes[id]?.provider === null || isDeleted(id)) continue
      await this.offer(id, resource, provider)
    }
  }

  /** Deletes a route in another provider, as asked in Tellwind. True when it is gone. */
  async deleteOnBoard(id: string, provider: string): Promise<boolean> {
    if (this.o.followed() === id) return false // when the course has ended
    this.deleting.add(id)
    try {
      await this.o.app.resourcesApi.deleteResource('routes', id, ...(provider === UNKNOWN_PROVIDER ? [] : [provider]))
      return true
    } catch (err) {
      try {
        const left = await this.o.app.resourcesApi.listResources('routes', {}, ...(provider === UNKNOWN_PROVIDER ? [] : [provider]))
        if (!(id in left)) return true
      } catch {
        // the provider does not answer: try again later
      }
      this.o.log(`route ${id} not deleted on board: ${(err as Error).message}`)
      return false
    } finally {
      setTimeout(() => this.deleting.delete(id), 5000).unref?.()
    }
  }
}

function bounds(v: unknown): number[] | undefined {
  const list = (Array.isArray(v) ? v : typeof v === 'string' ? v.replace(/[[\]]/g, '').split(',') : []).map(Number)
  return list.length === 4 && list.every(Number.isFinite) ? list : undefined
}
