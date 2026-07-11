import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { relative } from 'node:path'

const root = process.cwd()
const fixtureMarker = 'MATCHSEAL_FAKE_SECRET_FIXTURE'
const fixturePath = /(?:^|\/)(?:test|tests)\/fixtures\//
const envFile = /(?:^|\/)\.env(?:\.[^/]+)?$/
const walletFile = /(?:^|\/)(?:id_rsa|keystore(?:\.[^/]+)?|wallet(?:\.[^/]+)?|[^/]+\.(?:pem|key|seed|mnemonic))$/i
const sensitiveFilename = /(?:^|\/)[^/]*(?:private[_-]?key|secret[_-]?key|seed|mnemonic|api[_-]?key)[^/]*$/i
const contentPatterns = [
  ['private_key', /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:private[_ -]?key|secret[_ -]?key)\s*[:=]\s*['"]?(?:0x)?[a-f0-9]{32,}/i],
  ['seed_phrase', /\b(?:seed phrase|mnemonic)\s*[:=]/i],
  ['api_key_assignment', /\b(?:api[_-]?key|openai[_-]?api[_-]?key|anthropic[_-]?api[_-]?key|github[_-]?token)\s*[:=]\s*['"]?(?!example\b|dummy\b|fake\b|test\b|placeholder\b)[^\s'"`]+/i],
  ['wallet_material', /\b(?:wallet|keystore)\s*[:=]\s*['"]?(?:0x)?[a-f0-9]{32,}/i]
]

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'buffer' })
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
}

function isDocumentedFakeFixture(file, content) {
  return fixturePath.test(file) && content.includes(fixtureMarker)
}

const findings = []

for (const file of trackedFiles()) {
  const normalized = relative(root, file).replaceAll('\\', '/')
  const content = readFileSync(file, 'utf8')

  if (isDocumentedFakeFixture(normalized, content)) {
    continue
  }

  if (envFile.test(normalized) && !normalized.endsWith('.env.example')) {
    findings.push({ file: normalized, kind: 'environment_file' })
  }

  if (walletFile.test(normalized)) {
    findings.push({ file: normalized, kind: 'wallet_filename' })
  }

  if (sensitiveFilename.test(normalized)) {
    findings.push({ file: normalized, kind: 'sensitive_filename' })
  }

  for (const [kind, pattern] of contentPatterns) {
    if (pattern.test(content)) {
      findings.push({ file: normalized, kind })
    }
  }
}

process.stdout.write(`${JSON.stringify({ ok: findings.length === 0, findings })}\n`)

if (findings.length > 0) {
  process.exitCode = 1
}
