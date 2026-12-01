// Writes dist/build-info.json. Its buildTime is the clock-gate floor date:
// the plugin will not take snapshots while the system clock is earlier than this.
import { mkdirSync, writeFileSync } from 'node:fs'

mkdirSync('dist', { recursive: true })
writeFileSync('dist/build-info.json', JSON.stringify({ buildTime: new Date().toISOString() }) + '\n')
