import type { Delta } from '@signalk/server-api'
import { createFakeApp } from './fakeApp'

/** Signal K with its Resources and Course API: another provider ("resources-provider") beside the plugin's. */
export function createFakeSignalK() {
  const others: Record<string, any> = {}
  const course = { info: { activeRoute: null, nextPoint: null } as any, activated: [] as any[], cleared: 0 }
  /** What newer servers keep whatever the course is. */
  const kept = () => ('autoAdvance' in course.info ? { autoAdvance: course.info.autoAdvance } : {})
  const messages: any[] = []
  let provider: any = null
  let position = { latitude: 54, longitude: 10 }

  const deliver = (values: unknown[], source: string) => fake.deliver({ updates: [{ $source: source, values }] } as unknown as Delta)
  const get = async (id: string) => {
    if (others[id]) return { ...others[id], $source: 'resources-provider' }
    if (provider) return provider.methods.getResource(id)
    throw new Error('not found')
  }
  const fake = createFakeApp({
    registerResourceProvider: (p: unknown) => (provider = p),
    handleMessage: (_id: string, delta: any) => messages.push(...delta.updates.flatMap((u: any) => u.values)),
    resourcesApi: {
      listResources: async (_type: string, _q: unknown, id?: string) => ({
        ...(id !== 'signalk-tellwind' ? Object.fromEntries(Object.entries(others).map(([k, v]) => [k, { ...v, $source: 'resources-provider' }])) : {}),
        ...(provider && id !== 'resources-provider' ? await provider.methods.listResources({}) : {}),
      }),
      getResource: async (_type: string, id: string) => get(id),
      deleteResource: async (_type: string, id: string) => {
        if (!others[id]) throw new Error('not found')
        delete others[id]
        deliver([{ path: `resources.routes.${id}`, value: null }], 'resources-provider')
      },
    },
    getCourse: async () => course.info,
    activateRoute: async (dest: any) => {
      const line = (await get(dest.href.split('/').pop())).feature.geometry.coordinates
      const at = line[dest.reverse ? line.length - 1 - dest.pointIndex : dest.pointIndex]
      course.activated.push(dest)
      course.info = {
        ...kept(),
        activeRoute: { href: dest.href, reverse: dest.reverse, pointIndex: dest.pointIndex, pointTotal: line.length, name: '' },
        nextPoint: { type: 'RoutePoint', position: { latitude: at[1], longitude: at[0] }, name: 'WP' },
      }
    },
    clearDestination: async () => {
      course.cleared++
      course.info = { ...kept(), activeRoute: null, nextPoint: null }
    },
  })
  return {
    ...fake,
    others,
    course,
    messages,
    get provider() {
      return provider
    },
    get position() {
      return position
    },
    setPosition(p: typeof position) {
      position = p
    },
    deliver,
    /** Saves a route with the other provider, as Freeboard-SK does. */
    save(id: string, line: number[][]) {
      others[id] = { name: 'mine', feature: { type: 'Feature', geometry: { type: 'LineString', coordinates: line } } }
      deliver([{ path: `resources.routes.${id}`, value: others[id] }], 'resources-provider')
    },
  }
}
