// Run the mock ingest server for manual testing against a real Signal K server.
//   npm run mock-server -- [--port 3999] [--key test-key] [--mode ok|401|500|...]
// Needs Node >= 22.18 (runs the TypeScript mock directly via type stripping).
import { parseArgs } from 'node:util'
import { MODES, startMockIngestServer } from '../test/mock/mockIngestServer.ts'

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '3999' },
    key: { type: 'string', default: 'test-key' },
    mode: { type: 'string', default: 'ok' },
  },
})

const server = await startMockIngestServer({ apiKey: values.key, port: Number(values.port), mode: values.mode })
console.log(`Mock Tellwind ingest server on ${server.url}`)
console.log(`  Plugin config: Server URL = ${server.url}, API key = ${values.key}`)
console.log(`  Switch mode:   curl -X POST '${server.url}/__mode?mode=500'   (modes: ${MODES.join(', ')})`)
console.log(`  Inspect:       curl ${server.url}/__records`)

let last = 0
setInterval(() => {
  for (const r of server.requests.slice(last)) {
    const status = r.status === -1 ? 'dropped' : r.status
    console.log(`${new Date().toISOString()}  ${status}  records=${r.records} gzip=${r.gzip} bytes=${r.bytes}  stored=${server.records.size}`)
  }
  last = server.requests.length
}, 500)

process.on('SIGINT', async () => {
  await server.close()
  process.exit(0)
})
