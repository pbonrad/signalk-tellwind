#!/usr/bin/env node
// Checks that openapi/ingest.yaml matches the server's copy, contract/ingest.yaml in
// tellwind-server. The server's copy starts with a "# Copied from ..." comment header;
// leading comment lines are ignored on both sides.
//
//   node scripts/contract-sync.mjs            # local ../tellwind-server if present, else GitHub main
//   node scripts/contract-sync.mjs --remote   # always GitHub main
//   node scripts/contract-sync.mjs --local    # only the local checkout
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const OURS = fileURLToPath(new URL('../openapi/ingest.yaml', import.meta.url))
const LOCAL_SERVER = fileURLToPath(new URL('../../tellwind-server/contract/ingest.yaml', import.meta.url))
const REMOTE_SERVER = 'https://raw.githubusercontent.com/pbonrad/tellwind-server/main/contract/ingest.yaml'

function normalize(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let i = 0
  while (i < lines.length && lines[i].startsWith('#')) i++
  return lines.slice(i).join('\n').trimEnd() + '\n'
}

async function readLocal() {
  try {
    return { source: LOCAL_SERVER, text: await readFile(LOCAL_SERVER, 'utf8') }
  } catch (err) {
    if (err.code === 'ENOENT') return undefined
    throw err
  }
}

async function readRemote() {
  const res = await fetch(REMOTE_SERVER, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`GET ${REMOTE_SERVER} -> ${res.status}`)
  return { source: REMOTE_SERVER, text: await res.text() }
}

function firstDifference(a, b) {
  const x = a.split('\n')
  const y = b.split('\n')
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] !== y[i]) return { line: i + 1, ours: x[i], theirs: y[i] }
  }
  return undefined
}

const mode = process.argv.includes('--remote') ? 'remote' : process.argv.includes('--local') ? 'local' : 'auto'
try {
  const theirs = mode === 'remote' ? await readRemote() : ((await readLocal()) ?? (mode === 'local' ? undefined : await readRemote()))
  if (!theirs) throw new Error(`server contract not found at ${LOCAL_SERVER}`)
  const diff = firstDifference(normalize(await readFile(OURS, 'utf8')), normalize(theirs.text))
  if (diff) {
    console.error(`openapi/ingest.yaml differs from ${theirs.source} at line ${diff.line}:`)
    console.error(`  ours:   ${diff.ours ?? '<end of file>'}`)
    console.error(`  server: ${diff.theirs ?? '<end of file>'}`)
    console.error('A contract change must be made in both repositories.')
    process.exit(1)
  }
  console.log(`openapi/ingest.yaml matches ${theirs.source}`)
} catch (err) {
  console.error(`contract check failed: ${err.message}`)
  process.exit(2)
}
