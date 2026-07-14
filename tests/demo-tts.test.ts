import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, test } from 'vitest'

import {
  buildCanonicalMlxSpec,
  buildMlxSynthesisCommand,
  buildMlxSynthesisRequest,
  formatDemoCommandError,
  parseMlxSynthesisSummary,
  resolveDemoTtsConfig
} from '../scripts/demo-tts.mjs'
import { createProcessRegistry, runTrackedCommand } from '../scripts/demo-integrity.mjs'

const cues = [
  { id: 'problem', speech: 'The problem statement.' },
  { id: 'proof', speech: 'The proof statement.' }
]

const mlxScriptPath = fileURLToPath(new URL('../scripts/demo-tts-mlx.py', import.meta.url))
const ttsProjectPath = fileURLToPath(new URL('../ops/tts', import.meta.url))
const deterministicSeedSetting = ['MATCHSEAL', 'DEMO', 'TTS', 'SEED'].join('_')

describe('demo TTS', () => {
  test('defaults to the pinned Qwen3 voice on Apple Silicon', () => {
    expect(resolveDemoTtsConfig({})).toEqual({
      provider: 'mlx-qwen3',
      packageSpec: 'mlx-audio==0.4.5',
      pythonVersion: '3.13.11',
      uvProject: 'ops/tts',
      model: 'mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-6bit',
      modelRevision: '1c6c0ff58c43afa8df571facde2efa077efd85e2',
      voice: 'Ryan',
      language: 'English',
      instruction: 'Warm, confident, conversational American English product narrator. Speak briskly at about 165 words per minute with varied sentence melody, subtle energy, and crisp technical terms. Never sound like an announcer.',
      temperature: 0.6,
      topP: 0.9,
      repetitionPenalty: 1.2,
      maxTokens: 220,
      seed: 4831,
      tempo: 1
    })
  })

  test('validates deterministic MLX overrides', () => {
    expect(resolveDemoTtsConfig({
      MATCHSEAL_DEMO_TTS_VOICE: 'Aiden',
      [deterministicSeedSetting]: '99',
      MATCHSEAL_DEMO_TEMPO: '1.04'
    })).toMatchObject({ voice: 'Aiden', seed: 99, tempo: 1.04 })

    expect(() => resolveDemoTtsConfig({ MATCHSEAL_DEMO_TTS: 'remote-api' })).toThrow(/provider/i)
    expect(() => resolveDemoTtsConfig({ MATCHSEAL_DEMO_TTS_MODEL: '/tmp/unpinned-model' })).toThrow(/model/i)
    expect(() => resolveDemoTtsConfig({ [deterministicSeedSetting]: '1.5' })).toThrow(/seed/i)
    expect(() => resolveDemoTtsConfig({ MATCHSEAL_DEMO_TTS_MAX_TOKENS: '220.5' })).toThrow(/max tokens/i)
    expect(() => resolveDemoTtsConfig({ MATCHSEAL_DEMO_TEMPO: '1.3' })).toThrow(/tempo/i)
  })

  test('creates one deterministic output binding per cue', () => {
    const config = resolveDemoTtsConfig({ [deterministicSeedSetting]: '700' })
    expect(buildMlxSynthesisRequest(cues, '/tmp/matchseal-audio', config)).toEqual({
      schemaVersion: 1,
      provider: 'mlx-qwen3',
      packageSpec: config.packageSpec,
      pythonVersion: config.pythonVersion,
      uvProject: config.uvProject,
      model: config.model,
      modelRevision: config.modelRevision,
      voice: config.voice,
      language: config.language,
      instruction: config.instruction,
      temperature: config.temperature,
      topP: config.topP,
      repetitionPenalty: config.repetitionPenalty,
      maxTokens: config.maxTokens,
      seed: 700,
      outputDirectory: '/tmp/matchseal-audio',
      cues: [
        { id: 'problem', speech: 'The problem statement.', seed: 700, outputFile: '01-problem.raw.wav' },
        { id: 'proof', speech: 'The proof statement.', seed: 701, outputFile: '02-proof.raw.wav' }
      ]
    })
  })

  test('runs the pinned package in one Python synthesis process', () => {
    const config = resolveDemoTtsConfig({})
    expect(buildMlxSynthesisCommand('/repo/scripts/demo-tts-mlx.py', '/tmp/request.json', config)).toEqual({
      command: 'uv',
      args: [
        'run',
        '--project',
        '/repo/ops/tts',
        '--locked',
        '--python',
        '3.13.11',
        'python',
        '/repo/scripts/demo-tts-mlx.py',
        '--request',
        '/tmp/request.json'
      ]
    })
  })

  test('hashes a canonical synthesis spec without execution paths', () => {
    const config = resolveDemoTtsConfig({})
    const request = buildMlxSynthesisRequest(cues, '/tmp/one', config)
    expect(buildCanonicalMlxSpec(request)).toEqual({
      schemaVersion: 1,
      provider: 'mlx-qwen3',
      packageSpec: config.packageSpec,
      pythonVersion: config.pythonVersion,
      uvProject: config.uvProject,
      model: config.model,
      modelRevision: config.modelRevision,
      voice: config.voice,
      language: config.language,
      instruction: config.instruction,
      temperature: config.temperature,
      topP: config.topP,
      repetitionPenalty: config.repetitionPenalty,
      maxTokens: config.maxTokens,
      seed: config.seed,
      cues: request.cues
    })
    expect(buildCanonicalMlxSpec({ ...request, outputDirectory: '/tmp/two' })).toEqual(
      buildCanonicalMlxSpec(request)
    )
  })

  test('rejects seeds that overflow during cue derivation', () => {
    expect(() => buildMlxSynthesisRequest(
      cues,
      '/tmp/matchseal-audio',
      resolveDemoTtsConfig({ [deterministicSeedSetting]: String(Number.MAX_SAFE_INTEGER) })
    )).toThrow(/seed/i)
  })

  test('preserves the distinctive stderr from a failed tracked command', async () => {
    const registry = createProcessRegistry()
    try {
      await expect(runTrackedCommand(
        registry,
        process.execPath,
        ['-e', "console.error('tts-provider-detail'); process.exit(7)"]
      )).rejects.toSatisfy((error) => {
        expect(formatDemoCommandError('uv', error)).toMatch(/tts-provider-detail/)
        return true
      })
    } finally {
      await registry.terminateAll()
    }
  })

  test('validates and retains per-cue generation metrics', () => {
    const request = buildMlxSynthesisRequest(cues, '/tmp/matchseal-audio', resolveDemoTtsConfig({}))
    const summary = parseMlxSynthesisSummary(JSON.stringify({
      schemaVersion: 1,
      provider: request.provider,
      packageSpec: request.packageSpec,
      pythonVersion: request.pythonVersion,
      uvProject: request.uvProject,
      modelRevision: request.modelRevision,
      cueCount: request.cues.length,
      outputDirectory: request.outputDirectory,
      generated: request.cues.map((cue, index) => ({
        id: cue.id,
        outputFile: cue.outputFile,
        tokenCount: 100 + index,
        durationSeconds: 8.5 + index
      }))
    }), request)

    expect(summary.generated).toEqual([
      { id: 'problem', outputFile: '01-problem.raw.wav', tokenCount: 100, durationSeconds: 8.5 },
      { id: 'proof', outputFile: '02-proof.raw.wav', tokenCount: 101, durationSeconds: 9.5 }
    ])
  })

  test('executes the Python token-ceiling guard without loading the model', () => {
    const python = [
      'import importlib.util, sys',
      'from types import SimpleNamespace',
      'spec = importlib.util.spec_from_file_location("matchseal_demo_tts", sys.argv[1])',
      'module = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(module)',
      'try:',
      '    module.validate_generation_results("problem", [SimpleNamespace(token_count=220)], 220)',
      'except RuntimeError as error:',
      '    assert "safety ceiling" in str(error)',
      'else:',
      '    raise AssertionError("token ceiling was not enforced")',
      'print("token-ceiling-guard-ok")'
    ].join('\n')
    const result = spawnSync('python3', ['-c', python, mlxScriptPath], { encoding: 'utf8' })

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('token-ceiling-guard-ok')
  })

  test('validates the Python request before loading the model', () => {
    const directory = mkdtempSync(join(tmpdir(), 'matchseal-tts-'))
    try {
      const requestPath = join(directory, 'request.json')
      const request = buildMlxSynthesisRequest(cues, directory, resolveDemoTtsConfig({}))
      writeFileSync(requestPath, `${JSON.stringify(request)}\n`)

      const result = spawnSync('python3', [mlxScriptPath, '--request', requestPath, '--validate-only'], {
        encoding: 'utf8'
      })
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({
        schemaVersion: 1,
        provider: 'mlx-qwen3',
        packageSpec: 'mlx-audio==0.4.5',
        pythonVersion: '3.13.11',
        uvProject: 'ops/tts',
        modelRevision: '1c6c0ff58c43afa8df571facde2efa077efd85e2',
        cueCount: 2,
        outputDirectory: directory
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('rejects a local model path before loading model bytes', () => {
    const directory = mkdtempSync(join(tmpdir(), 'matchseal-tts-'))
    try {
      const requestPath = join(directory, 'request.json')
      const config = { ...resolveDemoTtsConfig({}), model: join(directory, 'local-model') }
      const request = buildMlxSynthesisRequest(cues, directory, config)
      writeFileSync(requestPath, `${JSON.stringify(request)}\n`)

      const result = spawnSync('python3', [mlxScriptPath, '--request', requestPath, '--validate-only'], {
        encoding: 'utf8'
      })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toMatch(/model.*pinned/i)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.each([
    'packageSpec',
    'pythonVersion',
    'uvProject',
    'model',
    'modelRevision',
    'temperature',
    'topP',
    'repetitionPenalty',
    'maxTokens'
  ])(
    'rejects a request without pinned %s metadata',
    (field) => {
      const directory = mkdtempSync(join(tmpdir(), 'matchseal-tts-'))
      try {
        const requestPath = join(directory, 'request.json')
        const request = buildMlxSynthesisRequest(cues, directory, resolveDemoTtsConfig({}))
        delete (request as unknown as Record<string, unknown>)[field]
        writeFileSync(requestPath, `${JSON.stringify(request)}\n`)

        const result = spawnSync('python3', [mlxScriptPath, '--request', requestPath, '--validate-only'], {
          encoding: 'utf8'
        })
        expect(result.status).not.toBe(0)
        expect(result.stderr).toContain(field)
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    }
  )

  test('keeps the dedicated MLX-Audio environment locked', () => {
    const result = spawnSync('uv', [
      'lock', '--project', ttsProjectPath, '--python', '3.13.11', '--check'
    ], { encoding: 'utf8' })

    expect(result.status, result.stderr).toBe(0)
  })

  test('rejects output paths that escape the synthesis directory', () => {
    const directory = mkdtempSync(join(tmpdir(), 'matchseal-tts-'))
    try {
      const requestPath = join(directory, 'request.json')
      const request = buildMlxSynthesisRequest(cues, directory, resolveDemoTtsConfig({}))
      writeFileSync(requestPath, JSON.stringify({
        ...request,
        cues: [{ ...request.cues[0], outputFile: '../escaped.wav' }]
      }))

      const result = spawnSync('python3', [mlxScriptPath, '--request', requestPath, '--validate-only'], {
        encoding: 'utf8'
      })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toMatch(/output file/i)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
