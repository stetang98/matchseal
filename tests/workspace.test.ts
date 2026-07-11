import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

describe('workspace contract', () => {
  it('pins Apache-2.0 and the QVAC Node floor', async () => {
    const pkg = JSON.parse(await readFile('package.json', 'utf8'))
    expect(pkg.license).toBe('Apache-2.0')
    expect(pkg.engines.node).toBe('>=22.17.0')
    expect(await readFile('LICENSE', 'utf8')).toContain('Apache License')
  })
})
