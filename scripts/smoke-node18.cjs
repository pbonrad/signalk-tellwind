#!/usr/bin/env node
// Runs the built plugin (dist/) once on the current Node version without any dev dependency:
// start → per-second sampling → one record → gzip upload to a throwaway local server → stop.
// CI uses it on Node 18, the oldest version the plugin supports (vitest needs Node >= 22).
//
//   npm run build && node scripts/smoke-node18.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')

const createPlugin = require(path.join(__dirname, '..', 'dist'))
const KEY = 'smoke-key'
const BOAT = 'urn:mrn:signalk:uuid:00000000-0000-4000-8000-000000000000'

async function main() {
  const received = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = Buffer.concat(chunks)
      if (req.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body)
      const ok = req.url === '/api/v1/ingest' && req.headers.authorization === `Bearer ${KEY}`
      if (ok) received.push(JSON.parse(body.toString('utf8')))
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' })
      res.end(ok ? JSON.stringify({ accepted: received.at(-1).records.length, duplicates: 0 }) : '{}')
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-smoke-'))
  const statuses = []
  const errors = []
  const callbacks = new Set()
  const debug = Object.assign(() => {}, { enabled: false })
  const app = {
    selfId: BOAT,
    setPluginStatus: (m) => statuses.push(m),
    setPluginError: (m) => errors.push(m),
    debug,
    error: (m) => errors.push(m),
    getDataDirPath: () => dataDir,
    subscriptionmanager: {
      subscribe: (_msg, unsubs, _err, cb) => {
        callbacks.add(cb)
        unsubs.push(() => callbacks.delete(cb))
      },
    },
  }

  const plugin = createPlugin(app, { intervalMs: 300, sampleMs: 20, align: false, clockFloor: new Date(0) })
  assert.equal(plugin.id, 'signalk-tellwind')
  assert.equal(typeof plugin.schema().properties, 'object')

  plugin.start({ serverUrl: `http://127.0.0.1:${port}`, apiKey: KEY, intervalMinutes: 1 }, () => {})
  const delta = {
    context: 'vessels.self',
    updates: [{ $source: 'smoke', values: [{ path: 'navigation.speedOverGround', value: 2.5 }] }],
  }
  for (const cb of callbacks) cb(delta)

  const deadline = Date.now() + 10_000
  const withSog = () => received.flatMap((r) => r.records).find((r) => r.values['navigation.speedOverGround'] !== null)
  while (!withSog() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
  await plugin.stop()
  server.close()
  fs.rmSync(dataDir, { recursive: true, force: true })

  assert.ok(withSog(), `no record with data received; errors: ${errors.join(' | ')}`)
  const req = received[0]
  assert.equal(req.schemaVersion, 2)
  assert.equal(req.boatId, BOAT)
  const rec = withSog()
  assert.ok(rec.samples > 0 && rec.intervalSeconds >= 1)
  assert.deepEqual(rec.values['navigation.speedOverGround'], { avg: 2.5, min: 2.5, max: 2.5, n: rec.values['navigation.speedOverGround'].n })
  assert.equal(callbacks.size, 0, 'stop() must unsubscribe')
  for (const s of [...statuses, ...errors]) assert.ok(!s.includes(KEY), 'API key leaked into a status')
  console.log(`ok: Node ${process.version}, ${received.length} upload(s), stopped cleanly`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
