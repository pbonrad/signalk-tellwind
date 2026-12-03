import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))

/** What the Signal K Appstore shows comes from package.json, as npm stores it. */
describe('Appstore entry (package.json)', () => {
  it('description fits npm, which cuts it at 255 characters', () => {
    expect(pkg.description.length).toBeLessThanOrEqual(255)
  })

  it('icon ships in the package; screenshots are absolute URLs', () => {
    const icon: string = pkg.signalk.appIcon
    expect(fs.existsSync(path.join(__dirname, '..', icon))).toBe(true)
    expect(pkg.files.some((f: string) => icon.startsWith(f))).toBe(true)
    for (const s of pkg.signalk.screenshots as string[]) expect(s).toMatch(/^https:\/\//)
  })
})
