import { describe, expect, it } from 'vitest'
import { readVessel, VesselReporter, type VesselDetails } from '../src/vessel'
import { validator } from './helpers/contract'

/** Signal K's self model as the vessel settings leave it (some plain values, some `{value}` nodes). */
function selfModel(model: Record<string, unknown>) {
  return (p: string): unknown => p.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), model)
}

describe('reading the vessel from Signal K', () => {
  it('MMSI, call sign and dimensions, plain or as value nodes', () => {
    const read = readVessel(
      selfModel({
        mmsi: '211234560',
        communication: { callsignVhf: ' DABC2 ' },
        design: { length: { value: { overall: 9.42 } }, beam: { value: 3.18 }, draft: { value: { maximum: 1.5 } }, airHeight: { value: 14.2 } },
      }),
    )
    expect(read).toEqual({ mmsi: '211234560', callsign: 'DABC2', length: 9.42, beam: 3.18, draft: 1.5, airHeight: 14.2 })
    expect(validator('VesselRequest')({ boatId: 'urn:x', ...read })).toBeNull()
  })

  it('leaves out what is missing or odd; never throws', () => {
    expect(readVessel(selfModel({}))).toEqual({})
    expect(readVessel(selfModel({ mmsi: 211234560, design: { length: { value: { overall: 0 } }, beam: { value: 'wide' } } }))).toEqual({ mmsi: '211234560' })
    expect(readVessel(selfModel({ mmsi: '1234' }))).toEqual({})
    expect(
      readVessel(() => {
        throw new Error('no such path')
      }),
    ).toEqual({})
  })
})

function fakeServer(statuses: Array<number | 'network'>) {
  const bodies: unknown[] = []
  const fetch = (async (_url: string, init: RequestInit) => {
    const s = statuses.shift() ?? 200
    if (s === 'network') throw new TypeError('fetch failed')
    bodies.push(JSON.parse(init.body as string))
    return new Response(JSON.stringify({ stored: [] }), { status: s })
  }) as unknown as typeof globalThis.fetch
  return { fetch, bodies }
}

describe('sending the vessel details', () => {
  const reporter = (fetch: typeof globalThis.fetch, read: () => VesselDetails) =>
    new VesselReporter({ serverUrl: 'http://tw.test/', apiKey: 'tw_x', boatId: 'urn:b', read, fetch })

  it('after a start and whenever they change; not again while the same', async () => {
    const server = fakeServer([])
    let details: VesselDetails = { mmsi: '211234560' }
    const r = reporter(server.fetch, () => details)
    await r.check()
    await r.check()
    details = { mmsi: '211234560', length: 9.42 }
    await r.check()
    expect(server.bodies).toEqual([
      { boatId: 'urn:b', mmsi: '211234560' },
      { boatId: 'urn:b', mmsi: '211234560', length: 9.42 },
    ])
  })

  it('retries after a server error or no network; an older server (404) ends it', async () => {
    const server = fakeServer(['network', 500, 200])
    const r = reporter(server.fetch, () => ({ beam: 3.1 }))
    await r.check()
    await r.check()
    await r.check()
    await r.check()
    expect(server.bodies).toHaveLength(2) // the 500, then the 200; the network error sent nothing

    const old = fakeServer([404])
    const r2 = reporter(old.fetch, () => ({ beam: 3.1 }))
    await r2.check()
    await r2.check()
    expect(old.bodies).toHaveLength(1)
  })
})
