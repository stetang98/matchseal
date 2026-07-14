import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const scannerPath = resolve('scripts/secret-scan.mjs')
const temporaryDirectories: string[] = []

async function trackedFixture(file: string, content: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'matchseal-secret-scan-'))
  temporaryDirectories.push(root)
  await execFileAsync('git', ['init', '--quiet'], { cwd: root })
  await mkdir(join(root, dirname(file)), { recursive: true })
  await writeFile(join(root, file), content)
  await execFileAsync('git', ['add', file], { cwd: root })
  return root
}

async function scan(root: string): Promise<{ ok: boolean; findings: Array<{ file: string; kind: string }> }> {
  try {
    const result = await execFileAsync(process.execPath, [scannerPath], { cwd: root })
    return JSON.parse(result.stdout)
  } catch (error) {
    const stdout = typeof error === 'object' && error !== null && 'stdout' in error
      ? String(error.stdout)
      : ''
    return JSON.parse(stdout)
  }
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('tracked-file secret scanner', () => {
  it.each(['pages.yml', 'pages.yaml'])('allows the GitHub Pages OIDC permission in %s', async (fileName) => {
    const oidcPermission = ['id', 'token'].join('-')
    const root = await trackedFixture(
      `.github/workflows/${fileName}`,
      `permissions:\n  contents: read\n  ${oidcPermission}: write\n`
    )

    await expect(scan(root)).resolves.toEqual({ ok: true, findings: [] })
  })

  it('rejects a noncanonical case variant of the OIDC permission', async () => {
    const noncanonicalPermission = ['ID', 'TOKEN'].join('-')
    const root = await trackedFixture(
      '.github/workflows/pages.yml',
      `permissions:\n  ${noncanonicalPermission}: write\n`
    )

    await expect(scan(root)).resolves.toEqual({
      ok: false,
      findings: [{ file: '.github/workflows/pages.yml', kind: 'api_key_assignment' }]
    })
  })

  it('rejects the OIDC permission outside a workflow', async () => {
    const oidcPermission = ['id', 'token'].join('-')
    const root = await trackedFixture('.github/pages.yml', `${oidcPermission}: write\n`)

    await expect(scan(root)).resolves.toEqual({
      ok: false,
      findings: [{ file: '.github/pages.yml', kind: 'api_key_assignment' }]
    })
  })

  it('rejects a non-write OIDC permission value', async () => {
    const oidcPermission = ['id', 'token'].join('-')
    const root = await trackedFixture('.github/workflows/pages.yml', `${oidcPermission}: read\n`)

    await expect(scan(root)).resolves.toEqual({
      ok: false,
      findings: [{ file: '.github/workflows/pages.yml', kind: 'api_key_assignment' }]
    })
  })

  it('continues to reject generic token assignments', async () => {
    const tokenName = ['api', 'token'].join('_')
    const root = await trackedFixture('config.yml', `${tokenName}: public-looking-but-sensitive\n`)

    await expect(scan(root)).resolves.toEqual({
      ok: false,
      findings: [{ file: 'config.yml', kind: 'api_key_assignment' }]
    })
  })
})
