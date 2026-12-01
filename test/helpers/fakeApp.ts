import type { ServerAPI } from '@signalk/server-api'

export interface FakeApp {
  app: ServerAPI
  statuses: string[]
  errors: string[]
  logs: string[]
}

/** Minimal stand-in for the Signal K ServerAPI, extended as phases need it. */
export function createFakeApp(overrides: Partial<Record<string, unknown>> = {}): FakeApp {
  const statuses: string[] = []
  const errors: string[] = []
  const logs: string[] = []
  const debug = Object.assign((msg: unknown, ...args: unknown[]) => logs.push([msg, ...args].join(' ')), {
    enabled: true,
  })
  const app = {
    selfId: 'urn:mrn:signalk:uuid:00000000-0000-4000-8000-000000000000',
    setPluginStatus: (msg: string) => statuses.push(msg),
    setPluginError: (msg: string) => errors.push(msg),
    debug,
    error: (msg: string) => logs.push(`ERROR ${msg}`),
    getDataDirPath: () => '/tmp/tellwind-test',
    ...overrides,
  } as unknown as ServerAPI
  return { app, statuses, errors, logs }
}
