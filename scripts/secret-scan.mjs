import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { relative } from 'node:path'

const root = process.cwd()
const fixtureMarker = 'MATCHSEAL_FAKE_SECRET_FIXTURE'
const fixturePath = /(?:^|\/)(?:test|tests)\/fixtures\//
const knownFakeSecretValues = new Set(['MATCHSEAL_FAKE_SECRET_VALUE'])
const envFile = /(?:^|\/)\.env(?:\.[^/]+)?$/
const walletFile = /(?:^|\/)(?:id_rsa|keystore(?:\.[^/]+)?|wallet(?:\.[^/]+)?|[^/]+\.(?:pem|key|seed|mnemonic))$/i
const sensitiveFilename = /(?:^|\/)[^/]*(?:private[_-]?key|secret[_-]?key|seed|mnemonic|api[_-]?key)[^/]*$/i
const githubWorkflow = /^\.github\/workflows\/[^/]+\.ya?ml$/
const secretAssignment = /\b((?:(?:api[_-]?key|private[_-]?key|secret[_-]?key|invite[_-]?key|mnemonic)|(?:[a-z][a-z0-9_-]*(?:api[_-]?key|private[_-]?key|secret[_-]?key|invite[_-]?key|mnemonic|seed(?:[_-]?phrase)?|token))))\s*[:=]\s*([^\r\n]+)/gi
const seedPhraseAssignment = /\bseed phrase\s*[:=]\s*([^\r\n]+)/gi
const privateKeyBlock = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/i
const walletMaterial = /\b(?:wallet|keystore)\s*[:=]\s*['"]?(?:0x)?[a-f0-9]{32,}/i

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'buffer' })
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
}

function isKnownFakeFixtureValue(file, content, value) {
  return fixturePath.test(file) && content.includes(fixtureMarker) && knownFakeSecretValues.has(value)
}

function assignedValue(rawValue) {
  const value = rawValue.trim()
  const quote = value.at(0)
  return (quote === '"' || quote === "'") && value.endsWith(quote) ? value.slice(1, -1) : value
}

function assignmentKind(name) {
  if (/invite[_-]?key$/i.test(name)) return 'invite_key_assignment'
  if (/api[_-]?key$|token$/i.test(name)) return 'api_key_assignment'
  if (/private[_-]?key$|secret[_-]?key$/i.test(name)) return 'private_key'
  return 'seed_phrase'
}

function isKnownSafeConfigurationAssignment(file, name, value) {
  return githubWorkflow.test(file) && name === 'id-token' && value === 'write'
}

const findings = []

for (const file of trackedFiles()) {
  const normalized = relative(root, file).replaceAll('\\', '/')
  const content = readFileSync(file, 'utf8')

  if (envFile.test(normalized) && !normalized.endsWith('.env.example')) {
    findings.push({ file: normalized, kind: 'environment_file' })
  }

  if (walletFile.test(normalized)) {
    findings.push({ file: normalized, kind: 'wallet_filename' })
  }

  if (sensitiveFilename.test(normalized)) {
    findings.push({ file: normalized, kind: 'sensitive_filename' })
  }

  for (const match of content.matchAll(secretAssignment)) {
    const [, name, rawValue] = match
    const value = assignedValue(rawValue)
    if (!isKnownFakeFixtureValue(normalized, content, value) &&
      !isKnownSafeConfigurationAssignment(normalized, name, value)) {
      findings.push({ file: normalized, kind: assignmentKind(name) })
    }
  }

  for (const match of content.matchAll(seedPhraseAssignment)) {
    const [, rawValue] = match
    if (!isKnownFakeFixtureValue(normalized, content, assignedValue(rawValue))) {
      findings.push({ file: normalized, kind: 'seed_phrase' })
    }
  }

  if (privateKeyBlock.test(content)) {
    findings.push({ file: normalized, kind: 'private_key' })
  }

  if (walletMaterial.test(content)) {
    findings.push({ file: normalized, kind: 'wallet_material' })
  }
}

process.stdout.write(`${JSON.stringify({ ok: findings.length === 0, findings })}\n`)

if (findings.length > 0) {
  process.exitCode = 1
}
