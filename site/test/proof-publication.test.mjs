// @vitest-environment node

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { withExclusiveProofPublication } from '../../scripts/proof-publication.mjs'

const roots = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function proofPath() {
  const root = await mkdtemp(path.join(tmpdir(), 'matchseal-proof-publication-'))
  roots.push(root)
  return path.join(root, 'proof.json')
}

describe('exclusive proof publication', () => {
  it('removes stale proof when the current verification fails', async () => {
    const destination = await proofPath()
    await writeFile(destination, '{"stale":true}\n')

    await expect(withExclusiveProofPublication({
      proofPath: destination,
      task: async () => { throw new Error('verification failed') }
    })).rejects.toThrow(/verification failed/i)

    await expect(readFile(destination, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('publishes one complete JSON file without shared temporary paths', async () => {
    const destination = await proofPath()

    await withExclusiveProofPublication({
      proofPath: destination,
      task: async ({ writeJson }) => writeJson({ generation: 1, verified: true })
    })

    expect(JSON.parse(await readFile(destination, 'utf8'))).toEqual({ generation: 1, verified: true })
    expect((await readdir(path.dirname(destination))).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('serializes concurrent publishers so generations cannot interleave', async () => {
    const destination = await proofPath()
    let releaseFirst
    const firstPaused = new Promise((resolve) => { releaseFirst = resolve })
    let markFirstStarted
    const firstStarted = new Promise((resolve) => { markFirstStarted = resolve })
    let secondStarted = false

    const first = withExclusiveProofPublication({
      proofPath: destination,
      task: async ({ writeJson }) => {
        markFirstStarted()
        await firstPaused
        await writeJson({ generation: 1 })
      }
    })
    await firstStarted
    const second = withExclusiveProofPublication({
      proofPath: destination,
      task: async ({ writeJson }) => {
        secondStarted = true
        await writeJson({ generation: 2 })
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(secondStarted).toBe(false)

    releaseFirst()
    await Promise.all([first, second])

    expect(JSON.parse(await readFile(destination, 'utf8'))).toEqual({ generation: 2 })
  })
})
