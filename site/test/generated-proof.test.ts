import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { generatedProofDigest, generatedProofManifest } from '../src/generated-proof.js'

const siteRoot = resolve(__dirname, '..')

describe('generated proof trust boundary', () => {
  it('keeps the imported proof module byte-for-byte consistent with public proof.json', () => {
    const publicProofText = readFileSync(resolve(siteRoot, 'public', 'proof.json'), 'utf8')
    const publicProof = JSON.parse(publicProofText)
    const digest = createHash('sha256').update(publicProofText).digest('hex')

    expect(generatedProofManifest).toEqual(publicProof)
    expect(generatedProofDigest).toBe(digest)
  })
})
