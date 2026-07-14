import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const temporaryRepositories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRepositories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })))
})

type SecretScanResult = {
  status: number | null
  ok: boolean
  findings: Array<{ file: string; kind: string }>
}

type SecretScanResultWithOutput = SecretScanResult & { output: string }

async function runSecretScan(files: Record<string, string>): Promise<SecretScanResult>
async function runSecretScan(files: Record<string, string>, includeOutput: true): Promise<SecretScanResultWithOutput>
async function runSecretScan(files: Record<string, string>, includeOutput = false): Promise<SecretScanResult | SecretScanResultWithOutput> {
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

  const parsed = JSON.parse(result.stdout) as Omit<SecretScanResult, 'status'>

  return includeOutput ? {
    status: result.status,
    output: result.stdout,
    ...parsed
  } : {
    status: result.status,
    ...parsed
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

  it('invalidates the workspace fingerprint when the locked TTS project changes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'matchseal-fingerprint-'))
    temporaryRepositories.push(directory)
    const projectPath = join(directory, 'ops', 'tts', 'pyproject.toml')
    await mkdir(dirname(projectPath), { recursive: true })
    await writeFile(projectPath, '[project]\nname = "voice-a"\n')
    execFileSync('git', ['init', '--quiet'], { cwd: directory })
    execFileSync('git', ['add', '.'], { cwd: directory })

    const fingerprint = () => {
      const script = `import { computeWorkspaceFingerprint } from ${JSON.stringify(new URL('../scripts/evidence-sources.mjs', import.meta.url).href)}; console.log(await computeWorkspaceFingerprint(process.argv[1]))`
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, directory], { encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.trim()
    }
    const before = fingerprint()
    await writeFile(projectPath, '[project]\nname = "voice-b"\n')

    expect(fingerprint()).not.toBe(before)
  })

  it('reports prefixed secrets, invite-key assignments, and real credentials in marked fixture files', async () => {
    const apiKeyName = ['QVAC', 'API', 'KEY'].join('_')
    const privateKeyName = ['MATCHSEAL', 'PRIVATE', 'KEY'].join('_')
    const anotherPrivateKeyName = ['ANOTHER', 'PRIVATE', 'KEY'].join('_')
    const mnemonicName = ['WALLET', 'MNEMONIC'].join('_')
    const inviteKeyName = ['MATCHSEAL', 'INVITE', 'KEY'].join('_')
    const keyMaterial = `0x${'a'.repeat(64)}`
    const almostFakeValue = ['MATCHSEAL_FAKE_SECRET_VALUE', 'actual-material'].join(' ')
    const content = [
      'MATCHSEAL_FAKE_SECRET_FIXTURE',
      `${apiKeyName}=live-qvac-key`,
      `${privateKeyName}=${keyMaterial}`,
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

  it('reports exact and prefixed sensitive assignment names without printing secret values', async () => {
    const names = {
      api: ['API', 'KEY'].join('_'),
      privateName: ['PRIVATE', 'KEY'].join('_'),
      mnemonicName: 'MNEMONIC',
      invite: ['INVITE', 'KEY'].join('_'),
      prefixedApi: ['QVAC', 'API', 'KEY'].join('_'),
      prefixedPrivateName: ['MATCHSEAL', 'PRIVATE', 'KEY'].join('_'),
      prefixedMnemonicName: ['WALLET', 'MNEMONIC'].join('_'),
      prefixedInvite: ['MATCHSEAL', 'INVITE', 'KEY'].join('_')
    }
    const secrets = {
      apiValue: 'exact-api-secret',
      keyMaterial: `0x${'b'.repeat(64)}`,
      phraseValue: 'exact mnemonic secret phrase',
      inviteValue: 'exact-invite-secret',
      prefixedApiValue: 'prefixed-api-secret',
      prefixedKeyMaterial: `0x${'c'.repeat(64)}`,
      prefixedPhraseValue: 'prefixed mnemonic secret phrase',
      prefixedInviteValue: 'prefixed-invite-secret'
    }
    const content = [
      names.api + '=' + secrets.apiValue,
      names.privateName + '=' + secrets.keyMaterial,
      names.mnemonicName + '=' + secrets.phraseValue,
      names.invite + '=' + secrets.inviteValue,
      names.prefixedApi + '=' + secrets.prefixedApiValue,
      names.prefixedPrivateName + '=' + secrets.prefixedKeyMaterial,
      names.prefixedMnemonicName + '=' + secrets.prefixedPhraseValue,
      names.prefixedInvite + '=' + secrets.prefixedInviteValue
    ].join('\n')

    const result = await runSecretScan({ 'config.env.example': content }, true)

    expect(result.status).toBe(1)
    expect(result.ok).toBe(false)
    expect(result.findings).toEqual(expect.arrayContaining([
      { file: 'config.env.example', kind: 'api_key_assignment' },
      { file: 'config.env.example', kind: 'private_key' },
      { file: 'config.env.example', kind: 'seed_phrase' },
      { file: 'config.env.example', kind: 'invite_key_assignment' }
    ]))
    expect(result.findings.filter((finding) => finding.kind === 'api_key_assignment')).toHaveLength(2)
    expect(result.findings.filter((finding) => finding.kind === 'private_key')).toHaveLength(2)
    expect(result.findings.filter((finding) => finding.kind === 'seed_phrase')).toHaveLength(2)
    expect(result.findings.filter((finding) => finding.kind === 'invite_key_assignment')).toHaveLength(2)
    expect(result.output).not.toContain(secrets.apiValue)
    expect(result.output).not.toContain(secrets.keyMaterial)
    expect(result.output).not.toContain(secrets.phraseValue)
    expect(result.output).not.toContain(secrets.inviteValue)
    expect(result.output).not.toContain(secrets.prefixedApiValue)
    expect(result.output).not.toContain(secrets.prefixedKeyMaterial)
    expect(result.output).not.toContain(secrets.prefixedPhraseValue)
    expect(result.output).not.toContain(secrets.prefixedInviteValue)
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
