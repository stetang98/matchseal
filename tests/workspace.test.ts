import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const temporaryRepositories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRepositories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })))
})

async function runSecretScan(files: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), 'matchseal-secret-scan-'))
  temporaryRepositories.push(directory)

  execFileSync('git', ['init', '--quiet'], { cwd: directory })
  await Promise.all(Object.entries(files).map(async ([file, content]) => {
    const path = join(directory, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
  }))
  execFileSync('git', ['add', '.'], { cwd: directory })

  const result = spawnSync(process.execPath, [resolve('scripts/secret-scan.mjs')], {
    cwd: directory,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })

  return {
    status: result.status,
    ...JSON.parse(result.stdout) as { ok: boolean; findings: Array<{ file: string; kind: string }> }
  }
}

describe('workspace contract', () => {
  it('pins Apache-2.0 and the QVAC Node floor', async () => {
    const pkg = JSON.parse(await readFile('package.json', 'utf8'))
    expect(pkg.license).toBe('Apache-2.0')
    expect(pkg.engines.node).toBe('>=22.17.0')
    expect(await readFile('LICENSE', 'utf8')).toContain('Apache License')
  })

  it('references a strict project that typechecks the current tests and Vitest config', async () => {
    const config = JSON.parse(await readFile('tsconfig.json', 'utf8'))
    const testConfig = JSON.parse(await readFile('tsconfig.tests.json', 'utf8'))

    expect(config.files).toEqual([])
    expect(config.references).toContainEqual({ path: './tsconfig.tests.json' })
    expect(testConfig.compilerOptions.composite).toBe(true)
    expect(testConfig.compilerOptions.strict).toBe(true)
    expect(testConfig.include).toEqual(['tests/**/*.ts', 'vitest.config.ts'])
  })

  it('reports prefixed secrets, invite-key assignments, and real credentials in marked fixture files', async () => {
    const apiKeyName = ['QVAC', 'API', 'KEY'].join('_')
    const privateKeyName = ['MATCHSEAL', 'PRIVATE', 'KEY'].join('_')
    const anotherPrivateKeyName = ['ANOTHER', 'PRIVATE', 'KEY'].join('_')
    const mnemonicName = ['WALLET', 'MNEMONIC'].join('_')
    const inviteKeyName = ['MATCHSEAL', 'INVITE', 'KEY'].join('_')
    const privateKey = `0x${'a'.repeat(64)}`
    const almostFakeValue = ['MATCHSEAL_FAKE_SECRET_VALUE', 'actual-material'].join(' ')
    const content = [
      'MATCHSEAL_FAKE_SECRET_FIXTURE',
      `${apiKeyName}=live-qvac-key`,
      `${privateKeyName}=${privateKey}`,
      `${anotherPrivateKeyName}=${almostFakeValue}`,
      `${mnemonicName}=real seed phrase`,
      `${inviteKeyName}=live-invite-key`
    ].join('\n')

    const result = await runSecretScan({ 'tests/fixtures/mixed-secrets.env.example': content })

    expect(result.status).toBe(1)
    expect(result.ok).toBe(false)
    expect(result.findings.map((finding) => finding.kind)).toEqual(expect.arrayContaining([
      'api_key_assignment',
      'private_key',
      'seed_phrase',
      'invite_key_assignment'
    ]))
    expect(result.findings.filter((finding) => finding.kind === 'private_key')).toHaveLength(2)
  })

  it('allows only exact known fake secret values in documented fixture files', async () => {
    const apiKeyName = ['QVAC', 'API', 'KEY'].join('_')
    const privateKeyName = ['MATCHSEAL', 'PRIVATE', 'KEY'].join('_')
    const mnemonicName = ['WALLET', 'MNEMONIC'].join('_')
    const inviteKeyName = ['MATCHSEAL', 'INVITE', 'KEY'].join('_')
    const content = [
      'MATCHSEAL_FAKE_SECRET_FIXTURE',
      `${apiKeyName}=MATCHSEAL_FAKE_SECRET_VALUE`,
      `${privateKeyName}=MATCHSEAL_FAKE_SECRET_VALUE`,
      `${mnemonicName}=MATCHSEAL_FAKE_SECRET_VALUE`,
      `${inviteKeyName}=MATCHSEAL_FAKE_SECRET_VALUE`
    ].join('\n')

    const result = await runSecretScan({ 'tests/fixtures/known-fakes.env.example': content })

    expect(result).toEqual({ status: 0, ok: true, findings: [] })
  })
})
