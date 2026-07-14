import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, open, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { computeWorkspaceFingerprint } from './evidence-sources.mjs'

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(scriptDirectory, '..')
const outputPath = path.join(rootDir, 'proof', 'test-run.json')
const vitestCli = path.join(rootDir, 'node_modules', 'vitest', 'vitest.mjs')

const suites = Object.freeze([
  { name: 'core', cwd: rootDir, args: ['run'] },
  { name: 'desktop', cwd: path.join(rootDir, 'apps', 'desktop'), args: ['run', '--config', 'vitest.config.ts'] },
  { name: 'evidence-site', cwd: path.join(rootDir, 'site'), args: ['run'] }
])

function runSuite(suite, reportPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      vitestCli,
      ...suite.args,
      '--reporter=json',
      `--outputFile=${reportPath}`
    ], {
      cwd: suite.cwd,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code !== 0) {
        reject(new Error(`${suite.name} tests failed (${code ?? signal ?? 'unknown'})\n${stdout}${stderr}`))
        return
      }
      resolve()
    })
  })
}

export function summarizeVitestReport(name, report) {
  if (report?.success !== true || report.numFailedTests !== 0 || report.numFailedTestSuites !== 0) {
    throw new Error(`${name} report is not successful`)
  }
  for (const key of ['numPassedTests', 'numFailedTests', 'numPendingTests', 'numTotalTestSuites']) {
    if (!Number.isSafeInteger(report[key]) || report[key] < 0) throw new Error(`${name} report has invalid counts`)
  }
  return {
    name,
    testFiles: report.numTotalTestSuites,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    skipped: report.numPendingTests
  }
}

async function writeAtomicJson(destination, value) {
  const temporaryPath = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`
  )
  try {
    const handle = await open(temporaryPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o644)
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporaryPath, destination)
    const directory = await open(path.dirname(destination), constants.O_RDONLY)
    try { await directory.sync() } finally { await directory.close() }
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

async function main() {
  await rm(outputPath, { force: true })
  const fingerprintBefore = await computeWorkspaceFingerprint(rootDir)
  const reportDirectory = await mkdtemp(path.join(tmpdir(), 'matchseal-test-evidence-'))
  try {
    const summaries = []
    for (const suite of suites) {
      const reportPath = path.join(reportDirectory, `${suite.name}.json`)
      await runSuite(suite, reportPath)
      summaries.push(summarizeVitestReport(suite.name, JSON.parse(await readFile(reportPath, 'utf8'))))
    }
    const fingerprintAfter = await computeWorkspaceFingerprint(rootDir)
    if (fingerprintAfter !== fingerprintBefore) throw new Error('Source files changed while tests were running')
    const totals = summaries.reduce((result, suite) => ({
      passed: result.passed + suite.passed,
      failed: result.failed + suite.failed,
      skipped: result.skipped + suite.skipped
    }), { passed: 0, failed: 0, skipped: 0 })
    await writeAtomicJson(outputPath, {
      schemaVersion: 1,
      completedAt: new Date().toISOString(),
      command: 'npm run test',
      sourceFingerprint: fingerprintAfter,
      success: totals.failed === 0,
      ...totals,
      suites: summaries
    })
    process.stdout.write(`${JSON.stringify({ output: 'proof/test-run.json', ...totals, suites: summaries.length })}\n`)
  } finally {
    await rm(reportDirectory, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`test evidence failed: ${message}\n`)
    process.exitCode = 1
  })
}
